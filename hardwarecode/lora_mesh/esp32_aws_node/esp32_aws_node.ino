/*
 * =================================================================================
 * FLAPMAIN AUTOMATIC WEATHER STATION (AWS) LORA MESH NODE — ESP32 EDITION
 * ESP32 DevKit + SX1278 LoRa + DHT22 + BMP280 or BMP085/180 + MQ-2 + MQ-9 + LDR +
 * Anemometer + Wind vane + Tipping-bucket rain gauge
 *
 * Sends the same 58-byte LoRaMeshPacket as nano_aws_node, so the gateway,
 * repeaters, walkies and dashboard treat it exactly like a Nano station.
 *
 * Online mode (secrets.h with Wi-Fi + FLAPMAIN_DEVICE_ID + FLAPMAIN_DEVICE_KEY):
 *  - Host: uploads its own readings straight to FlapMain over Wi-Fi (as well as LoRa).
 *  - Gateway: forwards other stations' weather and walkie text / SOS heard over LoRa to
 *    FlapMain, confirms walkie broadcasts, and sends FlapMain app messages to walkies.
 *  - OTA: firmware updates from the dashboard / Flap under its own device ID.
 *  Copies of one reading that arrive through several gateways are stored once
 *  (same node ID + message ID).
 *
 * Air quality: MQ-9 (CO) and MQ-2 (smoke) resistances are turned into ppm estimates and
 * an AQI (US EPA scale 0..500, the higher of the CO and smoke sub-indices). Over LoRa the
 * MQ-2 reading and AQI ride in the weather packet's text ("RAIN:1.23;MQ2:456;AQI:87"),
 * so the packet stays 58 bytes and older gateways keep working.
 *
 * Differences from the Nano build:
 *  - 12-bit ADC (0..4095) is scaled to 0..1023 for light and gas, so dashboard
 *    thresholds stay the same.
 *  - Battery is read with calibrated analogReadMilliVolts().
 *  - Anemometer ISR is in IRAM; message IDs start from the hardware RNG.
 *  - Pins are set in config.h (3.3 V logic, ADC1 only).
 *
 * Libraries: LoRa (Sandeep Mistry), DHT sensor library, Adafruit BMP085 Library,
 * Adafruit BMP280 Library (+ Adafruit Unified Sensor, Adafruit BusIO).
 * =================================================================================
 */

#include "lora_mesh_protocol.h"
#include "config.h"

// The sketch needs its own config.h and lora_mesh_protocol.h next to it. Open the
// whole "esp32_aws_node" folder in the Arduino IDE, not a lone .ino file (the IDE then
// creates a new folder without these files).
#if !defined(LORA_SCK_PIN)
#error "Wrong or missing config.h: copy the whole esp32_aws_node folder (.ino + config.h + lora_mesh_protocol.h)"
#endif
#if !defined(PKT_TYPE_ACK) || !defined(DEFAULT_MAX_TTL)
#error "Wrong lora_mesh_protocol.h: use the one from the esp32_aws_node folder"
#endif
#if !defined(MQ2_PIN) || !defined(MQ_DIVIDER)
#error "Old config.h: copy config.h from the esp32_aws_node folder (MQ-2 / air quality settings are missing)"
#endif
// Wi-Fi, device ID and key (copy secrets.h.example to secrets.h).
#if __has_include("secrets.h")
#include "secrets.h"
#endif

// Older secrets.h files used OTA_* names
#if !defined(WIFI_SSID) && defined(OTA_WIFI_SSID)
#define WIFI_SSID OTA_WIFI_SSID
#define WIFI_PASSWORD OTA_WIFI_PASSWORD
#endif
#if !defined(FLAPMAIN_SERVER) && defined(OTA_SERVER)
#define FLAPMAIN_SERVER OTA_SERVER
#endif
#if !defined(FLAPMAIN_DEVICE_KEY) && defined(OTA_DEVICE_KEY)
#define FLAPMAIN_DEVICE_KEY OTA_DEVICE_KEY
#endif

// ---- Firmware version & OTA ----
// Bump FLAP_FW_VERSION for every build you upload to the dashboard.
#ifndef FLAP_FW_VERSION
#define FLAP_FW_VERSION "1.2.0"
#endif
#define FLAP_OTA_BOARD "esp32_aws_node"
#ifndef OTA_CHECK_HOURS
#define OTA_CHECK_HOURS 6
#endif
#if defined(WIFI_SSID) && defined(FLAPMAIN_SERVER) && defined(FLAPMAIN_DEVICE_KEY)
#define OTA_ENABLED 1
#include "flap_ota.h"
#else
#define OTA_ENABLED 0
#endif
// Online mode: the station has its own device in FlapMain and keeps Wi-Fi on
#if OTA_ENABLED && defined(FLAPMAIN_DEVICE_ID)
#define ONLINE_MODE 1
#else
#define ONLINE_MODE 0
#endif

#include <Adafruit_BMP085.h>
#include <Adafruit_BMP280.h>
#include <DHT.h>
#include <LoRa.h>
#include <Preferences.h>
#include <SPI.h>
#include <Wire.h>
#if ONLINE_MODE
#include <HTTPClient.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <time.h>
#endif

#if !defined(ESP32)
#error "esp32_aws_node is for ESP32 boards. Use nano_aws_node for the Arduino Nano."
#endif

// originNode is a single byte in the LoRa packet; larger IDs wrap (1003 -> 235).
#if AWS_NODE_ID < 1 || AWS_NODE_ID > 255
#error "AWS_NODE_ID must be 1..255 (it is sent as one byte in the LoRa packet)"
#endif

static_assert(sizeof(LoRaMeshPacket) == 58, "Old lora_mesh_protocol.h (packet is not 58 bytes): use the one from this sketch folder");

// Relay walkie text / SOS packets over LoRa (never weather). Off = pure AWS, least airtime.
#define ENABLE_AWS_SOS_RELAY false

// ---- Timing / thresholds ----
const unsigned long WIND_WINDOW_MS = 2000;   // anemometer counting window
const unsigned long RAIN_DEBOUNCE_MS = 300;  // tipping-bucket lockout
const int RAIN_THRESHOLD = 2048;             // ADC midpoint (12-bit) for switch state

// ---- Global state ----
volatile uint32_t pulseCount = 0;
unsigned long lastWindCalcTime = 0;
unsigned long lastTelemetryTime = 0;
unsigned long nextInterval = TELEMETRY_INTERVAL;
uint16_t msgSequenceCounter = 0;

float currentWindSpeed = 0.0f;
float currentTemp = 25.0f;
float currentHumidity = 50.0f;
uint16_t currentLight = 0;    // scaled 0..1023
uint16_t currentMq9Gas = 0;   // scaled 0..1023
uint16_t currentMq2Gas = 0;   // scaled 0..1023
int32_t currentPressure = 101325;
float currentAltitude = 0.0f;
uint16_t currentBatteryMv = 0;

// Air quality estimate (-1 = not known yet: heaters warming up / no clean-air reference)
float currentCoPpm = -1.0f;
float currentSmokePpm = -1.0f;
int currentAqi = -1;

float rainTotalMm = 0.0f;
int rainPrevState = 0;
unsigned long lastRainTipTime = 0;
uint32_t totalRainTips = 0;

// One MQ gas sensor (declared before the first function: Arduino puts prototypes there)
struct MqSensor {
  uint8_t pin;
  float cleanAirRatio;   // Rs/R0 in clean air
  float fixedR0;         // from config.h (0 = learn)
  const char *prefKey;
  float r0;              // kOhm, 0 = unknown
  float savedR0;
  unsigned long savedAt;
};

DHT dht(DHT_PIN, DHT22);
enum BaroType { BARO_NONE, BARO_BMP085, BARO_BMP280 };
BaroType baro = BARO_NONE;
Adafruit_BMP085 bmp085;
Adafruit_BMP280 bmp280;
MeshDedup dedupCache;
Preferences prefs;

// ---- ISR: anemometer pulse counter ----
void IRAM_ATTR countPulse() { pulseCount++; }

// ---- Wind direction from the four Hall sensors ----
const char *readWindDirectionStr() {
  bool n = digitalRead(NORTH_PIN) == LOW;
  bool e = digitalRead(EAST_PIN) == LOW;
  bool s = digitalRead(SOUTH_PIN) == LOW;
  bool w = digitalRead(WEST_PIN) == LOW;
  if (n && e) return "NE";
  if (n && w) return "NW";
  if (s && e) return "SE";
  if (s && w) return "SW";
  if (n) return "North";
  if (e) return "East";
  if (s) return "South";
  if (w) return "West";
  return "CALM";
}

// 12-bit reading scaled to the Nano's 10-bit range (keeps dashboard levels comparable).
uint16_t analogRead10(uint8_t pin) { return (uint16_t)(analogRead(pin) >> 2); }

uint16_t readBatteryMv() {
  uint32_t mv = analogReadMilliVolts(BATT_PIN); // calibrated pin voltage
  return (uint16_t)min<uint32_t>(65535, (uint32_t)(mv * BATTERY_DIVIDER));
}

// ===================== AIR QUALITY (MQ-2 + MQ-9) =====================
// Rs = sensor resistance (kOhm). Clean-air Rs/R0 and the ppm curves are from the
// Hanwei datasheets (log-log fits): MQ-2 smoke, MQ-9 carbon monoxide.
MqSensor mq2 = { MQ2_PIN, 9.83f, MQ2_R0_KOHM, "r0mq2", 0, 0, 0 };
MqSensor mq9 = { MQ9_PIN, 9.6f, MQ9_R0_KOHM, "r0mq9", 0, 0, 0 };

// The learned R0 sinks ~5 % a day so it follows sensor ageing; cleaner air lifts it again.
const float R0_DECAY_PER_READING = 1.0f - 0.05f / (86400000.0f / TELEMETRY_INTERVAL);

float mqResistance(uint8_t pin) {
  uint32_t mv = 0;
  for (int i = 0; i < 8; i++) mv += analogReadMilliVolts(pin);
  float vs = (mv / 8.0f / 1000.0f) * MQ_DIVIDER; // voltage at the module's AO
  vs = constrain(vs, 0.02f, MQ_SUPPLY_V - 0.02f);
  return MQ_RL_KOHM * (MQ_SUPPLY_V - vs) / vs;
}

void loadR0(MqSensor &m) {
  m.r0 = m.fixedR0 > 0 ? m.fixedR0 : prefs.getFloat(m.prefKey, 0.0f);
  m.savedR0 = m.r0;
}

void learnR0(MqSensor &m, float rs) {
  if (m.fixedR0 > 0 || millis() < MQ_WARMUP_MS) return;
  float candidate = rs / m.cleanAirRatio;
  m.r0 = m.r0 > 0 ? max(m.r0 * R0_DECAY_PER_READING, candidate) : candidate;
  // write to flash only on a real change, at most every 30 min
  if (fabsf(m.r0 - m.savedR0) > m.savedR0 * 0.02f && (m.savedAt == 0 || millis() - m.savedAt > 1800000UL)) {
    prefs.putFloat(m.prefKey, m.r0);
    m.savedR0 = m.r0;
    m.savedAt = millis();
  }
}

// Linear interpolation between EPA-style breakpoints {cLow, cHigh, iLow, iHigh}
int aqiFrom(float c, const float bp[][4], int rows) {
  if (c < 0) return -1;
  for (int i = 0; i < rows; i++) {
    if (c <= bp[i][1]) {
      float lo = i == 0 ? bp[i][0] : bp[i - 1][1];
      return (int)lroundf(bp[i][2] + (bp[i][3] - bp[i][2]) * (c - lo) / (bp[i][1] - lo));
    }
  }
  return 500;
}

// CO: US EPA 8-hour breakpoints (ppm)
const float CO_BP[][4] = { { 0, 4.4f, 0, 50 },     { 4.4f, 9.4f, 51, 100 },   { 9.4f, 12.4f, 101, 150 },
                           { 12.4f, 15.4f, 151, 200 }, { 15.4f, 30.4f, 201, 300 }, { 30.4f, 40.4f, 301, 400 },
                           { 40.4f, 50.4f, 401, 500 } };
// Smoke (MQ-2, ppm): no official scale; chosen so clean air reads "good" and a
// smoky room reads "unhealthy" or worse
const float SMOKE_BP[][4] = { { 0, 50, 0, 50 },       { 50, 150, 51, 100 },    { 150, 300, 101, 150 },
                              { 300, 600, 151, 200 }, { 600, 1000, 201, 300 }, { 1000, 2000, 301, 500 } };

void updateAirQuality() {
  float rs2 = mqResistance(mq2.pin), rs9 = mqResistance(mq9.pin);
  learnR0(mq2, rs2);
  learnR0(mq9, rs9);
  bool warm = millis() >= MQ_WARMUP_MS;
  currentSmokePpm = (warm && mq2.r0 > 0) ? constrain(3616.1f * powf(rs2 / mq2.r0, -2.675f), 0.0f, 10000.0f) : -1.0f;
  currentCoPpm = (warm && mq9.r0 > 0) ? constrain(599.65f * powf(rs9 / mq9.r0, -2.244f), 0.0f, 10000.0f) : -1.0f;
  int coAqi = aqiFrom(currentCoPpm, CO_BP, sizeof(CO_BP) / sizeof(CO_BP[0]));
  int smokeAqi = aqiFrom(currentSmokePpm, SMOKE_BP, sizeof(SMOKE_BP) / sizeof(SMOKE_BP[0]));
  currentAqi = max(coAqi, smokeAqi);
}

// ---- Read all sensors ----
void readAllSensors() {
  float t = dht.readTemperature();
  float h = dht.readHumidity();
  if (!isnan(h)) currentHumidity = h;

  if (baro == BARO_BMP280) {
    float p = bmp280.readPressure();
    if (p > 50000 && p < 120000) currentPressure = (int32_t)lroundf(p);
    if (isnan(t)) t = bmp280.readTemperature(); // DHT missing: use the barometer's thermometer
  } else if (baro == BARO_BMP085) {
    int32_t p = bmp085.readPressure();
    if (p > 50000 && p < 120000) currentPressure = p; // 500-1200 hPa sanity check
    if (isnan(t)) t = bmp085.readTemperature();
  }
  if (!isnan(t)) currentTemp = t;
  if (baro != BARO_NONE) currentAltitude = 44330.0f * (1.0f - powf(currentPressure / 101325.0f, 0.1903f));

  currentLight = analogRead10(LDR_PIN);
  currentMq9Gas = analogRead10(MQ9_PIN);
  currentMq2Gas = analogRead10(MQ2_PIN);
  currentBatteryMv = readBatteryMv();
  updateAirQuality();
}

// ---- Tipping bucket: count each switch state change (same rule as the Nano node) ----
void checkRainfallSensor() {
  unsigned long now = millis();
  int state = analogRead(RAIN_PIN) > RAIN_THRESHOLD ? 1 : 0;
  if (state != rainPrevState && now - lastRainTipTime >= RAIN_DEBOUNCE_MS) {
    lastRainTipTime = now;
    rainPrevState = state;
    rainTotalMm += RAIN_MM_PER_TIP;
    totalRainTips++;
    Serial.printf("🌧️ [RAIN] Tip detected! Total rain = %.3f mm (Tips: %lu)\n", rainTotalMm, (unsigned long)totalRainTips);
  }
}

// ===================== CLOUD (online mode) =====================
#if ONLINE_MODE
// HTTP runs in its own task, so a slow server never makes the radio miss packets.
struct CloudJob {
  char path[72];
  char *body;     // heap copy, freed by the task
  uint8_t kind;   // for log messages
};
enum { JOB_OWN, JOB_FORWARD, JOB_MESSAGE, JOB_ACK };
struct Downlink {  // an app message for the radio (cloud task -> loop)
  char outboxId[25];
  uint8_t target;
  uint8_t alert;
  char text[32];
};
QueueHandle_t cloudQ = nullptr;
QueueHandle_t downQ = nullptr;

String jsonEscape(const char *in) {
  String s;
  for (; in && *in; in++) {
    char c = *in;
    if (c == '"' || c == '\\') { s += '\\'; s += c; }
    else if ((unsigned char)c >= 32 && (unsigned char)c <= 126) s += c;
  }
  return s;
}

// Unix time once NTP has synced, else 0
unsigned long epochNow() {
  time_t t = time(nullptr);
  return t > 1700000000 ? (unsigned long)t : 0;
}

bool queueCloud(uint8_t kind, const String &path, const String &body) {
  if (!cloudQ || WiFi.status() != WL_CONNECTED) return false;
  CloudJob j;
  j.kind = kind;
  strlcpy(j.path, path.c_str(), sizeof(j.path));
  j.body = strdup(body.c_str());
  if (!j.body) return false;
  if (xQueueSend(cloudQ, &j, 0) != pdTRUE) {
    free(j.body);
    Serial.println(F("[CLOUD] Upload queue full: reading dropped"));
    return false;
  }
  return true;
}

// method "GET" or "POST"; returns the HTTP code (<0 = connection error)
int cloudRequest(const char *method, const char *path, const char *body, String *response = nullptr) {
  String url = FLAPMAIN_SERVER;
  while (url.endsWith("/")) url.remove(url.length() - 1);
  url += path;
  WiFiClient plain;
  WiFiClientSecure secure;
  HTTPClient http;
  bool ok;
  if (url.startsWith("https")) { secure.setInsecure(); ok = http.begin(secure, url); }
  else ok = http.begin(plain, url);
  if (!ok) return -1;
  http.setTimeout(4000);
  http.addHeader("Content-Type", "application/json");
  // No X-Device-Id header: the server would take it over the device_id of forwarded packets
  http.addHeader("X-Device-Key", FLAPMAIN_DEVICE_KEY);
  int code = !strcmp(method, "GET") ? http.GET() : http.POST(body ? body : "");
  if (response && code == 200) *response = http.getString();
  http.end();
  return code;
}

String jsonString(const String &body, const char *key) {
  String pattern = String("\"") + key + "\":\"";
  int start = body.indexOf(pattern);
  if (start < 0) return "";
  start += pattern.length();
  int end = start;
  while (end < (int)body.length() && !(body[end] == '"' && body[end - 1] != '\\')) end++;
  String v = body.substring(start, end);
  v.replace("\\\"", "\"");
  v.replace("\\\\", "\\");
  return v;
}

long jsonInt(const String &body, const char *key) {
  int start = body.indexOf(String("\"") + key + "\":");
  if (start < 0) return 0;
  return body.substring(start + strlen(key) + 3).toInt();
}

#if ENABLE_DOWNLINK
// Oldest app message waiting for the LoRa mesh (shared by all gateways)
void pollOutbox() {
  String body;
  if (cloudRequest("GET", "/v1/devices/" FLAPMAIN_DEVICE_ID "/outbox", nullptr, &body) != 200) return;
  if (body.indexOf("\"has_message\":true") < 0) return;
  Downlink d;
  memset(&d, 0, sizeof(d));
  strlcpy(d.outboxId, jsonString(body, "outbox_id").c_str(), sizeof(d.outboxId));
  strlcpy(d.text, jsonString(body, "text").c_str(), sizeof(d.text));
  d.target = (uint8_t)constrain(jsonInt(body, "target_node"), 0L, 255L);
  d.alert = (uint8_t)constrain(jsonInt(body, "alert_level"), 0L, 4L);
  if (d.text[0] && d.outboxId[0]) xQueueSend(downQ, &d, 0);
}
#endif

void cloudTask(void *) {
  static const char *names[] = { "Own reading", "Forwarded station", "Walkie message", "Delivery report" };
  unsigned long lastOutbox = 0;
  for (;;) {
    CloudJob j;
    if (xQueueReceive(cloudQ, &j, pdMS_TO_TICKS(250)) == pdTRUE) {
      int code = WiFi.status() == WL_CONNECTED ? cloudRequest("POST", j.path, j.body) : -1;
      const char *name = names[j.kind < 4 ? j.kind : 0];
      if (code == 202) Serial.printf("[CLOUD] %s held (HTTP 202): add it under Devices -> Discovered devices\n", name);
      else if (code == 200 || code == 201) Serial.printf("[CLOUD] %s %s\n", name, strstr(j.path, "/data") && code == 200 ? "already received via another gateway" : "saved");
      else if (code == 401) Serial.printf("[CLOUD] %s rejected (HTTP 401): check FLAPMAIN_DEVICE_KEY in secrets.h\n", name);
      else Serial.printf("[CLOUD] %s failed: %d\n", name, code);
      free(j.body);
    }
#if ENABLE_DOWNLINK
    if (WiFi.status() == WL_CONNECTED && millis() - lastOutbox > 5000) {
      lastOutbox = millis();
      pollOutbox();
    }
#endif
  }
}

// This station's reading, straight to FlapMain (same msg_id as the LoRa copy)
void uploadOwnReading(uint16_t msgId, const char *windDir) {
  String b = "{";
  b += "\"device_id\":\"" FLAPMAIN_DEVICE_ID "\",\"device_type\":\"weather_station_v1\",";
  b += "\"gateway_id\":\"" FLAPMAIN_DEVICE_ID "\",";
  b += "\"mesh_origin_node\":" + String(AWS_NODE_ID) + ",\"msg_id\":" + String(msgId) + ",";
  b += "\"temperature\":" + String(currentTemp, 2) + ",\"humidity\":" + String(currentHumidity, 2) + ",";
  b += "\"pressure\":" + String(currentPressure) + ",\"altitude\":" + String(currentAltitude, 2) + ",";
  b += "\"wind_speed\":" + String(currentWindSpeed, 1) + ",\"wind_direction\":\"" + String(getWindDirString(getWindDirCode(windDir))) + "\",";
  b += "\"light\":" + String(currentLight) + ",";
  b += "\"mq9_gas\":" + String(currentMq9Gas) + ",\"mq3_gas\":" + String(currentMq9Gas) + ",\"mq2_gas\":" + String(currentMq2Gas) + ",";
  if (currentAqi >= 0) b += "\"aqi\":" + String(currentAqi) + ",";
  if (currentCoPpm >= 0) b += "\"co_ppm\":" + String(currentCoPpm, 1) + ",";
  if (currentSmokePpm >= 0) b += "\"smoke_ppm\":" + String(currentSmokePpm, 1) + ",";
  b += "\"rain_mm\":" + String(rainTotalMm, 2) + ",\"rain_tips\":" + String(rainTotalMm, 2) + ",";
  b += "\"battery_mv\":" + String(currentBatteryMv) + ",\"alert_level\":0,";
  b += "\"firmware_ver\":\"" FLAP_FW_VERSION "\",\"ip_address\":\"" + WiFi.localIP().toString() + "\"";
  unsigned long t = epochNow();
  if (t) b += ",\"received_at\":" + String(t);
  b += "}";
  queueCloud(JOB_OWN, "/v1/devices/data", b);
}

#if ENABLE_GATEWAY
// Another station's weather packet heard over LoRa (same JSON as esp_gateway_node)
void forwardWeather(const LoRaMeshPacket &p, uint16_t msgId, int rssi, float snr) {
  char id[36];
  snprintf(id, sizeof(id), "flap-flap-aws-%03d-node", p.originNode);
  float rain = p.rain_mm_x100 > 0 ? p.rain_mm_x100 / 100.0f : (!strncmp(p.text_msg, "RAIN:", 5) ? atof(p.text_msg + 5) : 0.0f);
  float alt = p.pressure_pa > 0 ? 44330.0f * (1.0f - powf(p.pressure_pa / 101325.0f, 0.1903f)) : 0.0f;
  String b = "{";
  b += "\"gateway_id\":\"" FLAPMAIN_DEVICE_ID "\",\"device_id\":\"" + String(id) + "\",\"device_type\":\"weather_station_v1\",";
  b += "\"wind_speed\":" + String(p.wind_speed_x10 / 10.0f, 1) + ",\"wind_direction\":\"" + String(getWindDirString(p.wind_dir_code)) + "\",";
  b += "\"temperature\":" + String(p.temp_x10 / 10.0f, 2) + ",\"humidity\":" + String(p.hum_x10 / 10.0f, 2) + ",";
  b += "\"light\":" + String(p.light_val) + ",\"mq9_gas\":" + String(p.mq3_gas) + ",\"mq3_gas\":" + String(p.mq3_gas) + ",";
  b += "\"text_msg\":\"" + jsonEscape(p.text_msg) + "\",";
  b += "\"rain_tips\":" + String(rain, 2) + ",\"rain_mm\":" + String(rain, 2) + ",";
  b += "\"pressure\":" + String(p.pressure_pa) + ",\"altitude\":" + String(alt, 2) + ",\"battery_mv\":" + String(p.battery_mv) + ",";
  b += "\"mesh_origin_node\":" + String(p.originNode) + ",\"target_node\":" + String(p.targetNode) + ",";
  b += "\"mesh_hops_left\":" + String(p.ttl) + ",\"alert_level\":" + String(p.alert_level) + ",";
  b += "\"rssi\":" + String(rssi) + ",\"snr\":" + String(snr, 1) + ",\"msg_id\":" + String(msgId);
  unsigned long t = epochNow();
  if (t) b += ",\"received_at\":" + String(t);
  b += "}";
  queueCloud(JOB_FORWARD, "/v1/devices/data", b);
  Serial.printf("[GATEWAY] Station #%u -> FlapMain\n", p.originNode);
}

// Walkie text / SOS / heartbeat heard over LoRa
void forwardMessage(const LoRaMeshPacket &p, uint16_t msgId, int rssi, float snr) {
  const char *type = p.packetType == PKT_TYPE_SOS ? "sos" : (p.packetType == PKT_TYPE_HEARTBEAT ? "heartbeat" : "text");
  String b = "{";
  b += "\"gateway_id\":\"" FLAPMAIN_DEVICE_ID "\",\"origin_node\":" + String(p.originNode) + ",";
  b += "\"target_node\":" + String(p.targetNode) + ",\"message_type\":\"" + String(type) + "\",";
  b += "\"text\":\"" + jsonEscape(p.text_msg) + "\",\"alert_level\":" + String(p.alert_level) + ",";
  b += "\"battery_mv\":" + String(p.battery_mv) + ",\"hops_left\":" + String(p.ttl) + ",";
  b += "\"rssi\":" + String(rssi) + ",\"snr\":" + String(snr, 1) + ",\"msg_id\":" + String(msgId) + "}";
  queueCloud(JOB_MESSAGE, "/v1/devices/messages", b);
  Serial.printf("[GATEWAY] Walkie #%u %s -> FlapMain\n", p.originNode, type);
}
#endif // ENABLE_GATEWAY

// Recent app -> walkie messages, so a walkie's ACK can be matched to its outbox entry
struct SentDownlink { uint16_t msgId; uint8_t target; char outboxId[25]; };
SentDownlink sentDownlinks[8];
uint8_t sentDownlinkIdx = 0;

void reportWalkieAck(uint8_t fromNode, uint16_t ackedId) {
  for (SentDownlink &d : sentDownlinks) {
    if (d.outboxId[0] && d.msgId == ackedId && d.target == fromNode) {
      queueCloud(JOB_ACK, String("/v1/devices/outbox/") + d.outboxId + "/confirm", String("{\"node\":") + fromNode + "}");
      Serial.printf("[ACK] Walkie #%u confirmed app message %s\n", fromNode, d.outboxId);
      d.outboxId[0] = '\0';
      return;
    }
  }
}
#endif // ONLINE_MODE

// Message IDs for packets the station sends as BASE (ACKs, app messages)
uint16_t baseMsgCounter = 0;
uint16_t nextBaseMsgId() {
  if (baseMsgCounter == 0) baseMsgCounter = (uint16_t)(esp_random() % 60000) + 1;
  if (++baseMsgCounter == 0) baseMsgCounter = 1;
  return baseMsgCounter;
}

void sendBasePacket(uint8_t packetType, uint8_t target, uint8_t alert, const char *text, uint16_t id) {
  LoRaMeshPacket p;
  memset(&p, 0, sizeof(p));
  p.msgIdHi = id >> 8;
  p.msgIdLo = id & 0xFF;
  p.originNode = 0; // BASE
  p.targetNode = target;
  p.ttl = DEFAULT_MAX_TTL;
  p.packetType = packetType;
  p.alert_level = alert;
  strlcpy(p.text_msg, text, sizeof(p.text_msg));
  dedupCache.markSeen(0, id);
  LoRa.beginPacket();
  LoRa.write((uint8_t *)&p, sizeof(p));
  LoRa.endPacket();
  LoRa.receive();
}

// ---- Build and transmit one weather packet; returns its message ID ----
uint16_t sendMeshPacket(uint8_t packetType, uint8_t alertLevel, const char *windDir) {
  LoRaMeshPacket pkt;
  memset(&pkt, 0, sizeof(pkt));

  uint16_t msgId = msgSequenceCounter++;
  pkt.msgIdHi = msgId >> 8;
  pkt.msgIdLo = msgId & 0xFF;
  pkt.originNode = AWS_NODE_ID;
  pkt.targetNode = 0; // broadcast
  pkt.ttl = DEFAULT_MAX_TTL;
  pkt.packetType = packetType;
  pkt.temp_x10 = (int16_t)lroundf(currentTemp * 10.0f);
  pkt.hum_x10 = (uint16_t)lroundf(currentHumidity * 10.0f);
  pkt.pressure_pa = (uint32_t)currentPressure;
  pkt.wind_speed_x10 = (uint16_t)lroundf(currentWindSpeed * 10.0f);
  pkt.wind_dir_code = getWindDirCode(windDir);
  pkt.light_val = currentLight;
  pkt.battery_mv = currentBatteryMv;
  pkt.mq3_gas = currentMq9Gas;
  pkt.rain_mm_x100 = (uint16_t)lroundf(rainTotalMm * 100.0f);
  pkt.alert_level = alertLevel;
  // Rain as text for older gateways ("RAIN:x.xx"), then MQ-2 and AQI for new servers
  int n = snprintf(pkt.text_msg, sizeof(pkt.text_msg), "RAIN:%.2f;MQ2:%u", rainTotalMm, currentMq2Gas);
  if (currentAqi >= 0 && n > 0 && n < (int)sizeof(pkt.text_msg))
    snprintf(pkt.text_msg + n, sizeof(pkt.text_msg) - n, ";AQI:%d", currentAqi);

  dedupCache.markSeen(AWS_NODE_ID, msgId);

  Serial.println(F("\n=============================================="));
  Serial.printf("📤 [AWS TX #%d] Packet Msg ID #%u  Size=%u bytes\n", AWS_NODE_ID, msgId, (unsigned)sizeof(pkt));
  Serial.printf(" Temp=%.1f°C Hum=%.1f%% Pres=%ldPa Alt=%.1fm (%s)\n", currentTemp, currentHumidity, (long)currentPressure, currentAltitude,
                baro == BARO_BMP280 ? "BMP280" : (baro == BARO_BMP085 ? "BMP085/180" : "no barometer"));
  Serial.printf(" Wind=%.1fkm/h Dir=%s Light=%u Batt=%umV Rain=%.2fmm (%lu tips)\n",
                currentWindSpeed, windDir, currentLight, currentBatteryMv, rainTotalMm, (unsigned long)totalRainTips);
  if (currentAqi >= 0)
    Serial.printf(" MQ9=%u (CO %.1f ppm) MQ2=%u (smoke %.0f ppm) AQI=%d\n", currentMq9Gas, currentCoPpm, currentMq2Gas, currentSmokePpm, currentAqi);
  else
    Serial.printf(" MQ9=%u MQ2=%u AQI=-- (%s)\n", currentMq9Gas, currentMq2Gas, millis() < MQ_WARMUP_MS ? "gas heaters warming up" : "learning clean air");
  Serial.println(F("=============================================="));

  LoRa.beginPacket();
  LoRa.write((uint8_t *)&pkt, sizeof(pkt));
  bool ok = LoRa.endPacket() == 1; // blocking TX

  if (ok) Serial.printf("✅ [AWS TX OK] Packet #%u sent over 433MHz\n", msgId);
  else Serial.println(F("❌ [AWS TX FAIL] endPacket() returned 0!"));
  return msgId;
}

// ---- Incoming LoRa packets ----
// The station listens between transmissions for:
//  - "OTA:CHECK" from the base station (dashboard deployed new firmware),
//  - other stations and walkies to forward to FlapMain (online mode, ENABLE_GATEWAY),
//  - walkie text / SOS to relay over LoRa, when ENABLE_AWS_SOS_RELAY is on.
bool otaCheckRequested = false;

void handleIncoming() {
  int packetSize = LoRa.parsePacket();
  if (packetSize <= 0) return;
  if (packetSize != (int)sizeof(LoRaMeshPacket)) {
    while (LoRa.available()) LoRa.read(); // not our packet format
    return;
  }
  int rssi = LoRa.packetRssi();
  float snr = LoRa.packetSnr();

  LoRaMeshPacket rx;
  LoRa.readBytes((uint8_t *)&rx, sizeof(rx));
  rx.text_msg[sizeof(rx.text_msg) - 1] = '\0';
  uint16_t msgId = ((uint16_t)rx.msgIdHi << 8) | rx.msgIdLo;

  if (rx.originNode == AWS_NODE_ID) return;
  if (dedupCache.alreadySeen(rx.originNode, msgId)) return;
  dedupCache.markSeen(rx.originNode, msgId);

  if (rx.originNode == 0 && rx.packetType == PKT_TYPE_TEXT && !strcmp(rx.text_msg, "OTA:CHECK") &&
      (rx.targetNode == AWS_NODE_ID || rx.targetNode == 0)) {
#if OTA_ENABLED
    Serial.println(F("📡 [OTA] Update check requested over LoRa"));
    otaCheckRequested = true;
#else
    Serial.println(F("📡 [OTA] Update requested over LoRa, but OTA is off (no secrets.h with Wi-Fi details)"));
#endif
    if (rx.targetNode == AWS_NODE_ID) return; // addressed to us: don't relay
  }

#if ONLINE_MODE
  bool online = WiFi.status() == WL_CONNECTED;
  if (rx.packetType == PKT_TYPE_ACK) {
    if (rx.targetNode == 0 && online) reportWalkieAck(rx.originNode, (uint16_t)atol(rx.text_msg + 4)); // "ACK <id>"
  } else if (rx.originNode != 0) {
#if ENABLE_BASE_ACK
    // Walkie broadcast heard while online: tell the sender BASE has it
    if (online && (rx.packetType == PKT_TYPE_TEXT || rx.packetType == PKT_TYPE_SOS) && rx.targetNode == 0 && rx.text_msg[0]) {
      char ack[16];
      snprintf(ack, sizeof(ack), "ACK %u", msgId);
      delay(random(100, 300)); // let walkie relays of the original finish first
      sendBasePacket(PKT_TYPE_ACK, rx.originNode, 0, ack, nextBaseMsgId());
      Serial.printf("[ACK] Confirmed broadcast MsgID #%u to walkie #%u\n", msgId, rx.originNode);
    }
#endif
#if ENABLE_GATEWAY
    if (online) {
      if (rx.packetType == PKT_TYPE_WEATHER) forwardWeather(rx, msgId, rssi, snr);
      else if (rx.packetType == PKT_TYPE_TEXT || rx.packetType == PKT_TYPE_SOS || rx.packetType == PKT_TYPE_HEARTBEAT)
        forwardMessage(rx, msgId, rssi, snr);
    }
#endif
  }
#endif // ONLINE_MODE

#if ENABLE_AWS_SOS_RELAY
  if (rx.packetType != PKT_TYPE_SOS && rx.packetType != PKT_TYPE_TEXT && rx.packetType != PKT_TYPE_ACK) return;
  if (rx.ttl > 1) {
    rx.ttl--;
    delay(random(50, 150)); // jitter against collisions with other relays
    LoRa.beginPacket();
    LoRa.write((uint8_t *)&rx, sizeof(rx));
    LoRa.endPacket();
    LoRa.receive();
    Serial.printf("🔁 [AWS RELAY] MsgID #%u from Node #%u (type %u, TTL %u)\n", msgId, rx.originNode, rx.packetType, rx.ttl);
  }
#else
  (void)rssi; (void)snr;
#endif
}

#if ONLINE_MODE && ENABLE_DOWNLINK
// App message picked up by the cloud task: send it over LoRa, then report it sent
void sendPendingDownlink() {
  Downlink d;
  if (!downQ || xQueueReceive(downQ, &d, 0) != pdTRUE) return;
  uint16_t id = nextBaseMsgId();
  if (d.target > 0) { // walkies ACK direct messages
    SentDownlink &s = sentDownlinks[sentDownlinkIdx];
    s.msgId = id;
    s.target = d.target;
    strlcpy(s.outboxId, d.outboxId, sizeof(s.outboxId));
    sentDownlinkIdx = (sentDownlinkIdx + 1) % 8;
  }
  sendBasePacket(d.alert > 0 ? PKT_TYPE_SOS : PKT_TYPE_TEXT, d.target, d.alert, d.text, id);
  if (d.target) Serial.printf("[DOWNLINK] App message to walkie #%u: \"%s\"\n", d.target, d.text);
  else Serial.printf("[DOWNLINK] App message to all radios: \"%s\"\n", d.text);
  queueCloud(JOB_ACK, String("/v1/devices/outbox/") + d.outboxId + "/ack", "");
}
#endif

#if OTA_ENABLED && !ONLINE_MODE
// Join Wi-Fi, ask the dashboard for an update, switch Wi-Fi off again.
// On success the board reboots into the new firmware inside this call.
void runOtaCheck(const char *why) {
  Serial.printf("[OTA] Checking for firmware updates (%s)\n", why);
  LoRa.idle();
  FlapOta::checkWithWifi(WIFI_SSID, WIFI_PASSWORD);
  LoRa.receive();
}
#endif

// ---- Setup ----
void setup() {
  Serial.begin(115200);
  delay(500);
  Serial.printf("\n=== FlapMain ESP32 AWS LoRa Mesh Node v" FLAP_FW_VERSION " (Node #%d) ===\n", AWS_NODE_ID);

  pinMode(NORTH_PIN, INPUT_PULLUP);
  pinMode(EAST_PIN, INPUT_PULLUP);
  pinMode(SOUTH_PIN, INPUT_PULLUP);
  pinMode(WEST_PIN, INPUT_PULLUP);
  pinMode(WIND_SPEED_PIN, INPUT_PULLUP);
  attachInterrupt(digitalPinToInterrupt(WIND_SPEED_PIN), countPulse, FALLING);

  analogReadResolution(12);
  analogSetAttenuation(ADC_11db); // full 0..~3.1 V input range

  dht.begin();
  Serial.printf("[Setup] DHT22 on GPIO%d\n", DHT_PIN);
  Serial.printf("[Setup] LDR GPIO%d, MQ-9 GPIO%d, MQ-2 GPIO%d, Battery GPIO%d\n", LDR_PIN, MQ9_PIN, MQ2_PIN, BATT_PIN);

  prefs.begin("aws", false);
  loadR0(mq2);
  loadR0(mq9);
  Serial.printf("[Setup] Air quality: R0 MQ-2 %.1f k, MQ-9 %.1f k (%s); AQI after %lus warm-up\n", mq2.r0, mq9.r0,
                (MQ2_R0_KOHM > 0 && MQ9_R0_KOHM > 0) ? "from config.h" : "learned in clean air", MQ_WARMUP_MS / 1000);

  rainPrevState = analogRead(RAIN_PIN) > RAIN_THRESHOLD ? 1 : 0;
  Serial.printf("[Setup] Rain gauge on GPIO%d (initial state=%d)\n", RAIN_PIN, rainPrevState);

  // Barometer: BMP280 (0x76 / 0x77) or the older BMP085 / BMP180 (0x77)
  Wire.begin(I2C_SDA_PIN, I2C_SCL_PIN);
  Wire.setClock(100000);
  const uint8_t addrs[] = { 0x76, 0x77 };
  for (uint8_t a : addrs) {
    if (baro == BARO_NONE && (bmp280.begin(a, BMP280_CHIPID) || bmp280.begin(a, 0x60 /* BME280 */))) {
      baro = BARO_BMP280;
      bmp280.setSampling(Adafruit_BMP280::MODE_NORMAL, Adafruit_BMP280::SAMPLING_X2, Adafruit_BMP280::SAMPLING_X16,
                         Adafruit_BMP280::FILTER_X16, Adafruit_BMP280::STANDBY_MS_500);
      Serial.printf("[Setup] BMP280 on I2C (0x%02X) OK\n", a);
    }
  }
  if (baro == BARO_NONE && bmp085.begin()) {
    baro = BARO_BMP085;
    Serial.println(F("[Setup] BMP085/180 on I2C (0x77) OK"));
  }
  if (baro == BARO_NONE) Serial.println(F("[Setup] No BMP280 / BMP085 / BMP180 found, using 101325 Pa"));

  // Default SPI bus on our pins: works on every ESP32 variant (VSPI exists only on the original ESP32).
  SPI.begin(LORA_SCK_PIN, LORA_MISO_PIN, LORA_MOSI_PIN, LORA_SS_PIN);
  LoRa.setSPI(SPI);
  LoRa.setPins(LORA_SS_PIN, LORA_RST_PIN, LORA_DIO0_PIN);
  LoRa.setSPIFrequency(4000000);
  if (!LoRa.begin(LORA_FREQUENCY)) {
    Serial.printf("ERROR: SX1278 init FAILED. Wiring: VCC=3.3V GND SCK=%d MISO=%d MOSI=%d CS=%d RST=%d DIO0=%d\n",
                  LORA_SCK_PIN, LORA_MISO_PIN, LORA_MOSI_PIN, LORA_SS_PIN, LORA_RST_PIN, LORA_DIO0_PIN);
    while (true) delay(500);
  }
  LoRa.setSpreadingFactor(LORA_SPREADING_FACTOR);
  LoRa.setSignalBandwidth(LORA_BANDWIDTH);
  LoRa.setCodingRate4(LORA_CODING_RATE);
  LoRa.setTxPower(LORA_TX_POWER);
  LoRa.setSyncWord(LORA_SYNC_WORD);
  LoRa.enableCrc(); // must match every other node
  LoRa.receive();     // listen between transmissions

  Serial.printf("[LoRa] SX1278 online — SF%d / %dkHz / 4:%d / CRC / SyncWord=0x%02X / %u-byte packets\n",
                LORA_SPREADING_FACTOR, (int)(LORA_BANDWIDTH / 1000), LORA_CODING_RATE, LORA_SYNC_WORD, (unsigned)sizeof(LoRaMeshPacket));
  Serial.printf("[AWS Ready] Broadcasting telemetry every %lus.\n", (unsigned long)(TELEMETRY_INTERVAL / 1000));

#if ONLINE_MODE
  // Host + gateway: Wi-Fi stays on (connects in the background)
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  configTime(0, 0, "pool.ntp.org", "time.google.com");
  cloudQ = xQueueCreate(16, sizeof(CloudJob));
  downQ = xQueueCreate(4, sizeof(Downlink));
  xTaskCreatePinnedToCore(cloudTask, "cloud", 8192, nullptr, 1, nullptr, 0);
  FlapOta::onBeforeUpdate([]() { LoRa.sleep(); });
  FlapOta::begin(FLAPMAIN_SERVER, FLAPMAIN_DEVICE_ID, FLAPMAIN_DEVICE_KEY, AWS_NODE_ID);
  Serial.printf("[ONLINE] Device %s: own uploads %s, gateway %s, app messages %s\n", FLAPMAIN_DEVICE_ID,
                ENABLE_CLOUD_UPLOAD ? "on" : "off", ENABLE_GATEWAY ? "on" : "off", ENABLE_DOWNLINK ? "on" : "off");
#elif OTA_ENABLED
  char otaId[32];
  snprintf(otaId, sizeof(otaId), "flap-flap-aws-%03d-node", AWS_NODE_ID);
  FlapOta::onBeforeUpdate([]() { LoRa.sleep(); });
  FlapOta::begin(FLAPMAIN_SERVER, otaId, FLAPMAIN_DEVICE_KEY, AWS_NODE_ID);
  Serial.println("[OTA] LoRa-only station. Add FLAPMAIN_DEVICE_ID to secrets.h for its own device ID, uploads and gateway.");
#else
  Serial.println("[OTA] Off: add secrets.h (see secrets.h.example) for Wi-Fi, uploads, gateway and OTA.");
#endif
  Serial.println();

  // Random start so radios don't drop our packets as duplicates after a reboot.
  msgSequenceCounter = (uint16_t)(esp_random() % 60000) + 1;

  // Stagger the first packet by node ID to avoid collisions with other stations.
  const unsigned long phaseOffset = ((AWS_NODE_ID - 1) % 4) * 1200UL;
  lastWindCalcTime = millis();
  lastTelemetryTime = millis() - TELEMETRY_INTERVAL + phaseOffset;
}

// ---- Main loop ----
void loop() {
  unsigned long now = millis();

  checkRainfallSensor();

  if (now - lastWindCalcTime >= WIND_WINDOW_MS) {
    noInterrupts();
    uint32_t cnt = pulseCount;
    pulseCount = 0;
    interrupts();
    float elapsed = (now - lastWindCalcTime) / 1000.0f;
    currentWindSpeed = (elapsed > 0 && cnt > 0) ? (cnt / elapsed) * WIND_CALIBRATION_K : 0.0f;
    lastWindCalcTime = now;
  }

  if (now - lastTelemetryTime >= nextInterval) {
    lastTelemetryTime = now;
    nextInterval = TELEMETRY_INTERVAL + random(0, 300); // jitter avoids periodic collisions
    readAllSensors();
    const char *windDir = readWindDirectionStr();
    uint16_t msgId = sendMeshPacket(PKT_TYPE_WEATHER, 0, windDir);
    LoRa.receive();
#if ONLINE_MODE && ENABLE_CLOUD_UPLOAD
    if (WiFi.status() == WL_CONNECTED) uploadOwnReading(msgId, windDir);
#else
    (void)msgId;
#endif
  }

  handleIncoming();

#if ONLINE_MODE
  static bool wasOnline = false;
  bool online = WiFi.status() == WL_CONNECTED;
  if (online != wasOnline) {
    wasOnline = online;
    if (online) Serial.printf("[WIFI] Connected to \"%s\" as %s\n", WIFI_SSID, WiFi.localIP().toString().c_str());
    else Serial.println(F("[WIFI] Disconnected; LoRa keeps working, reconnecting..."));
  }
#if ENABLE_DOWNLINK
  sendPendingDownlink();
#endif
  if (otaCheckRequested) {
    otaCheckRequested = false;
    FlapOta::requestCheck();
  }
  FlapOta::loop(); // checks every 10 min; reboots into new firmware if one is deployed
#elif OTA_ENABLED
  // Update check: 1 min after boot, every OTA_CHECK_HOURS, or when asked over LoRa.
  static unsigned long nextOtaCheck = 60000UL;
  if (otaCheckRequested) {
    otaCheckRequested = false;
    runOtaCheck("requested over LoRa");
  } else if ((long)(now - nextOtaCheck) >= 0) {
    nextOtaCheck = now + OTA_CHECK_HOURS * 3600000UL;
    runOtaCheck("scheduled");
  }
#endif

  delay(10);
}
