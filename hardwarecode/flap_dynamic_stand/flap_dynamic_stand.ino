/*
 * FlapMain IoT — Dynamic Stand (dashboard-controlled sign)
 * ESP32 + 1.8" ST7735 TFT (128x160, SPI)
 *
 * The screen shows what is set on the dashboard's "Dynamic Stands" page: theme, title,
 * message, footer, optional QR code and logo, brightness. The stand polls the server every
 * STAND_POLL_MS with the content version it is showing and only downloads new content
 * when that changes. The last content is saved in flash, so the stand shows it straight
 * after a reboot, even without Wi-Fi. Firmware updates come from the Firmware page (OTA).
 *
 * Setup: copy config.h.example to config.h and fill it in. In the dashboard, add the stand
 * on Hardware & Devices with device type "dynamic_stand", activate it, and use its own key.
 * Libraries: Adafruit GFX Library, Adafruit ST7735 and ST7789 Library, ArduinoJson
 * (QR codes: qrcodegen.c/.h in this folder, Project Nayuki, MIT licence)
 *
 * Layouts (chosen on the dashboard):
 *  - standard:    title bar, message, footer; a QR of up to 100 characters sits next to the
 *                 message (a longer one switches to qr_side)
 *  - qr_side:     landscape, big QR on white at the left, logo / title / message at the right
 *  - qr_portrait: stand mounted upright (payment standee): title bar, big QR, message below
 * QR codes up to 250 characters (bank / Fonepay / NepalPay payment QRs), never under 2 px per module.
 *
 * WIRING (ESP32 DevKit, hardware SPI):
 *   1.8" TFT (ST7735)
 *   VCC   -> 3V3
 *   GND   -> GND
 *   SCK   -> GPIO18
 *   SDA   -> GPIO23   (SPI data, not I2C)
 *   A0/DC -> GPIO16
 *   RESET -> GPIO17
 *   CS    -> GPIO5
 *   LED   -> GPIO4    (brightness from the dashboard; or 3V3 for always full)
 */

#include <WiFi.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <Preferences.h>
#include <SPI.h>
#include <ArduinoJson.h>
#include <Adafruit_GFX.h>
#include <Adafruit_ST7735.h>
#include <Fonts/FreeSansBold9pt7b.h>
#include <Fonts/FreeSansBold12pt7b.h>
#if __has_include(<esp_arduino_version.h>)
#include <esp_arduino_version.h>
#endif
#include "qrcodegen.h"
#include "stand_logo.h"

// ===================== CONFIGURATION =====================
#if __has_include("config.h")
#include "config.h"
#else
#error "Copy config.h.example to config.h in this folder and fill in Wi-Fi, server, device ID and key"
#endif

#ifndef STAND_POLL_MS
#define STAND_POLL_MS 4000
#endif

#ifndef FLAP_FW_VERSION
#define FLAP_FW_VERSION "1.2.0"
#endif
#define FLAP_OTA_BOARD "flap_dynamic_stand"
#include "flap_ota.h"

// ===================== PINS =====================
#ifndef TFT_CS
#define TFT_CS   5
#endif
#ifndef TFT_DC
#define TFT_DC   16
#endif
#ifndef TFT_RST
#define TFT_RST  17
#endif
#ifndef TFT_BL
#define TFT_BL   4    // backlight PWM; -1 if LED is wired to 3V3
#endif
#ifndef TFT_TAB
#define TFT_TAB  INITR_BLACKTAB // try INITR_GREENTAB / INITR_REDTAB if colours or edges are off
#endif
#ifndef TFT_ROTATION
#define TFT_ROTATION 1 // landscape 160x128; 3 = upside down
#endif
#ifndef TFT_ROTATION_PORTRAIT
#define TFT_ROTATION_PORTRAIT 0 // "qr_portrait" layout, 128x160; 2 = the other way up
#endif

Adafruit_ST7735 tft(TFT_CS, TFT_DC, TFT_RST); // hardware SPI: SCK 18, MOSI 23

// ===================== STATE =====================
Preferences prefs;
String contentJson = "";    // last content from the server (also saved in flash)
long shownVersion = 0;      // 0 = nothing yet
unsigned long lastPoll = 0, lastPollOk = 0;
bool offlineShown = false;
uint16_t dotBg = 0;         // colour under the offline dot on the current screen
const unsigned QR_INLINE_MAX = 100; // longer QR text -> full-screen QR

// ===================== THEMES & FONTS =====================
// Types used in function signatures must come before the first function (Arduino prototypes).
struct Theme { uint16_t bg, text, muted, header, headerText; };
// Fonts tried for the message, biggest first. lineH = line spacing, ascent = baseline offset.
struct FontChoice { const GFXfont* font; uint8_t size; int lineH; int ascent; };
const FontChoice MESSAGE_FONTS[] = {
  { &FreeSansBold12pt7b, 1, 22, 17 },
  { &FreeSansBold9pt7b,  1, 17, 13 },
  { nullptr,             1, 10, 0 },  // built-in 6x8 font
};

// Keep in sync with THEMES in frontend/src/pages/DynamicStands.jsx
Theme themeFor(const String& name) {
  if (name == "light") return { 0xFFFF, 0x18E3, 0x6B4D, 0x2A99, 0xFFFF };
  if (name == "dark")  return { 0x0841, 0xFFFF, 0x9CF3, 0x2A99, 0xFFFF };
  if (name == "warm")  return { 0x2104, 0xFFFF, 0xC618, 0xFC60, 0x0000 };
  if (name == "green") return { 0x0841, 0xFFFF, 0x9CF3, 0x05E0, 0xFFFF };
  return { 0x23B6, 0xFFFF, 0xC67F, 0x1A71, 0xFFFF };   // "brand": Flap blue
}

// ===================== DRAWING HELPERS =====================
int W() { return tft.width(); }
int H() { return tft.height(); }

void setBrightness(int percent) {
#if TFT_BL >= 0
  percent = constrain(percent, 10, 100);
  uint32_t duty = (uint32_t)percent * 255 / 100;
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
  static bool attached = false;
  if (!attached) { ledcAttach(TFT_BL, 5000, 8); attached = true; }
  ledcWrite(TFT_BL, duty);
#else
  static bool attached = false;
  if (!attached) { ledcSetup(0, 5000, 8); ledcAttachPin(TFT_BL, 0); attached = true; }
  ledcWrite(0, duty);
#endif
#endif
}

// The built-in fonts are ASCII only: turn other characters (UTF-8) into '?'
String asciiOnly(const String& s) {
  String out; out.reserve(s.length());
  for (unsigned i = 0; i < s.length(); i++) {
    uint8_t c = s[i];
    if (c == '\n' || (c >= 32 && c < 127)) out += (char)c;
    else if (c >= 0xC0) out += '?'; // first byte of a multi-byte character
    // continuation bytes (0x80-0xBF) are skipped
  }
  return out;
}

uint16_t blend565(uint16_t a, uint16_t b, int t /*0..15, 15 = b*/) {
  int r = ((a >> 11) * (15 - t) + (b >> 11) * t) / 15;
  int g = (((a >> 5) & 63) * (15 - t) + ((b >> 5) & 63) * t) / 15;
  int bl = ((a & 31) * (15 - t) + (b & 31) * t) / 15;
  return (r << 11) | (g << 5) | bl;
}

// Logo blended onto the background colour, written row by row
void drawLogo(int x, int y, uint16_t bg) {
  uint16_t row[STAND_LOGO_W];
  tft.startWrite();
  tft.setAddrWindow(x, y, STAND_LOGO_W, STAND_LOGO_H);
  for (int r = 0; r < STAND_LOGO_H; r++) {
    for (int c = 0; c < STAND_LOGO_W; c++) {
      int i = r * STAND_LOGO_W + c;
      uint8_t b = pgm_read_byte(&STAND_LOGO_A[i >> 1]);
      int a = (i & 1) ? (b & 0x0F) : (b >> 4);
      row[c] = blend565(bg, pgm_read_word(&STAND_LOGO[i]), a);
    }
    tft.writePixels(row, STAND_LOGO_W);
  }
  tft.endWrite();
}

// Text width with the current font
int textWidth(const String& s) {
  int16_t x1, y1; uint16_t w, h;
  tft.getTextBounds(s, 0, 0, &x1, &y1, &w, &h);
  return w;
}

void useFont(const FontChoice& f) { tft.setFont(f.font); tft.setTextSize(f.size); }

// Word-wrap text into lines that fit maxW. Returns false if it needs more than maxLines.
bool wrapText(const String& text, int maxW, int maxLines, String* lines, int& count) {
  count = 0;
  int start = 0;
  while (start <= (int)text.length()) {
    int nl = text.indexOf('\n', start);
    String para = text.substring(start, nl < 0 ? text.length() : nl);
    String line = "";
    int i = 0;
    while (i <= (int)para.length()) {
      int sp = para.indexOf(' ', i);
      String word = para.substring(i, sp < 0 ? para.length() : sp);
      String trial = line.length() ? line + " " + word : word;
      if (textWidth(trial) <= maxW || line.length() == 0) {
        line = trial;
        // a single word wider than the line: cut it
        while (textWidth(line) > maxW && line.length() > 1) line.remove(line.length() - 1);
      } else {
        if (count >= maxLines) return false;
        lines[count++] = line;
        line = word;
      }
      if (sp < 0) break;
      i = sp + 1;
    }
    if (count >= maxLines) return false;
    lines[count++] = line;
    if (nl < 0) break;
    start = nl + 1;
  }
  return true;
}

// Message auto-sized to the biggest font that fits the box, centred both ways
void drawMessage(const String& msg, int x, int y, int w, int h, uint16_t color) {
  if (!msg.length()) return;
  const int MAX_LINES = 12;
  String lines[MAX_LINES];
  int count = 0;
  for (const FontChoice& f : MESSAGE_FONTS) {
    useFont(f);
    int maxLines = min(MAX_LINES, h / f.lineH);
    if (maxLines < 1) continue;
    bool fits = wrapText(msg, w, maxLines, lines, count);
    if (!fits && f.font != nullptr) continue;
    int top = y + (h - count * f.lineH) / 2;
    tft.setTextColor(color);
    for (int i = 0; i < count; i++) {
      int lx = x + (w - textWidth(lines[i])) / 2;
      tft.setCursor(lx, top + i * f.lineH + (f.font ? f.ascent : 1));
      tft.print(lines[i]);
    }
    break;
  }
  tft.setFont(nullptr);
  tft.setTextSize(1);
}

// ---- QR codes ----
// Encoded once into a static buffer, then drawn. Low error correction; version 5 (37 modules,
// up to 106 characters) fits the 84 px box next to the message, version 10 (57 modules, up to
// 271 characters) the payment layouts. Modules are never smaller than 2 px.
static uint8_t qrBuf[qrcodegen_BUFFER_LEN_FOR_VERSION(10)];
static uint8_t qrTmp[qrcodegen_BUFFER_LEN_FOR_VERSION(10)];

// Returns the QR size in modules, 0 if it needs more than maxVersion
int encodeQr(const String& text, int maxVersion) {
  if (!qrcodegen_encodeText(text.c_str(), qrTmp, qrBuf, qrcodegen_Ecc_LOW, 1, maxVersion, qrcodegen_Mask_AUTO, true)) return 0;
  return qrcodegen_getSize(qrBuf);
}

// Draw the encoded QR centred in a size x size box with a `quiet`-module white border.
// Returns the drawn width in px, 0 if the box gives less than 2 px per module.
int drawEncodedQr(int x, int y, int size, int quiet) {
  int n = qrcodegen_getSize(qrBuf);
  int m = size / (n + 2 * quiet);
  if (m < 2) return 0;
  int total = (n + 2 * quiet) * m;
  int ox = x + (size - total) / 2, oy = y + (size - total) / 2;
  tft.fillRect(ox, oy, total, total, 0xFFFF);
  for (int r = 0; r < n; r++)
    for (int c = 0; c < n; c++)
      if (qrcodegen_getModule(qrBuf, c, r)) tft.fillRect(ox + (c + quiet) * m, oy + (r + quiet) * m, m, m, 0x0000);
  return total;
}

// Small text (built-in font) wrapped into a column; returns the y below the last line
int drawSmallText(const String& text, int x, int y, int w, int maxLines, uint16_t color, bool center = true) {
  if (!text.length() || maxLines < 1) return y;
  const int MAX = 12;
  String lines[MAX];
  int count = 0;
  useFont(MESSAGE_FONTS[2]);
  if (!wrapText(text, w, min(maxLines, MAX), lines, count)) count = min(maxLines, MAX); // cut the rest
  tft.setTextColor(color);
  for (int i = 0; i < count; i++) {
    int lx = center ? x + (w - textWidth(lines[i])) / 2 : x;
    tft.setCursor(lx, y + i * 10);
    tft.print(lines[i]);
  }
  return y + count * 10;
}

// Title in the bold 9 pt font if it fits the width, otherwise the small font
void drawTitleText(const String& title, int x, int y, int w, int h, uint16_t color) {
  tft.setFont(&FreeSansBold9pt7b);
  if (textWidth(title) <= w) {
    tft.setTextColor(color);
    tft.setCursor(x + (w - textWidth(title)) / 2, y + (h + 12) / 2);
    tft.print(title);
    tft.setFont(nullptr);
    return;
  }
  tft.setFont(nullptr);
  drawSmallText(title, x, y + (h - 8) / 2, w, 1, color);
}

// Text colour for the title on white: the theme's bar colour, unless it is too light
uint16_t titleOnWhite(const Theme& t) {
  return (t.header == 0xFC60 || t.header == 0x05E0) ? 0x18E3 : t.header;
}

// ---- Layout "qr_side" (landscape): big QR on white at the left, logo / title / message right ----
bool renderQrSide(const Theme& t, const String& title, const String& message, const String& footer,
                  const String& qrText, bool showLogo) {
  tft.setRotation(TFT_ROTATION);
  int n = encodeQr(qrText, 10);
  if (!n) return false;
  tft.fillScreen(0xFFFF);                      // the white screen is the QR's quiet zone
  dotBg = 0xFFFF;
  // As big as fits the height, but leave a >= 56 px text column when 2 px modules allow it
  int m = max(2, min((H() - 4) / n, (W() - 12 - 56) / n));
  int qrW = n * m;
  if (!drawEncodedQr(4, (H() - qrW) / 2, qrW, 0)) return false;
  int colX = 4 + qrW + 5, colW = W() - colX - 3;
  int y = 6;
  if (showLogo && colW >= STAND_LOGO_W) {
    drawLogo(colX + (colW - STAND_LOGO_W) / 2, y, 0xFFFF);
    y += STAND_LOGO_H + 6;
  }
  tft.fillRect(colX, y, colW, 2, t.header);    // theme accent line
  y += 6;
  y = drawSmallText(title, colX, y, colW, 3, titleOnWhite(t));
  if (title.length()) y += 4;
  int footerLines = footer.length() ? 2 : 0;
  int msgLines = (H() - 4 - footerLines * 10 - y) / 10;
  y = drawSmallText(message, colX, y, colW, msgLines, 0x18E3);
  drawSmallText(footer, colX, H() - 3 - footerLines * 10, colW, footerLines, 0x6B4D);
  return true;
}

// ---- Layout "qr_portrait": stand mounted upright like a payment standee ----
// Title bar, the QR as big as possible on white, message (and footer) underneath.
bool renderQrPortrait(const Theme& t, const String& title, const String& message, const String& footer,
                      const String& qrText) {
  tft.setRotation(TFT_ROTATION_PORTRAIT);
  int n = encodeQr(qrText, 10);
  if (!n) return false;
  const int need = (n + 2) * 2;                // smallest QR: 2 px per module, 1-module border
  int header = title.length() ? 22 : 0;
  int textLines = (message.length() ? 2 : 0) + (footer.length() ? 1 : 0);
  // shrink the text area (then the title bar) until the QR fits
  while (textLines > 0 && header + need + textLines * 10 + 6 > H()) textLines--;
  if (header + need > H()) header = 0;
  int textH = textLines ? textLines * 10 + 6 : 0;
  int qrTop = header, qrH = H() - header - textH;

  tft.fillScreen(t.bg);
  if (header) {
    tft.fillRect(0, 0, W(), header, t.header);
    drawTitleText(title, 2, 0, W() - 4, header, t.headerText);
  }
  dotBg = header ? t.header : 0xFFFF;
  tft.fillRect(0, qrTop, W(), qrH, 0xFFFF);    // white panel = generous quiet zone
  int size = min(W(), qrH);
  if (!drawEncodedQr((W() - size) / 2, qrTop + (qrH - size) / 2, size, 1)) return false;
  if (textLines) {
    int y = qrTop + qrH + 3;
    int footerLines = (footer.length() && textLines > (message.length() ? 2 : 0)) ? 1 : 0; // message first
    int msgLines = textLines - footerLines;
    y = drawSmallText(message, 2, y, W() - 4, msgLines, t.text);
    drawSmallText(footer, 2, y, W() - 4, footerLines, t.muted);
  }
  return true;
}

// Small red dot in the top-right corner while the server can't be reached
void drawOfflineDot(bool offline, uint16_t bg) {
  tft.fillCircle(W() - 5, 4, 2, offline ? 0xF800 : bg);
}

void showQrError() {
  tft.setRotation(TFT_ROTATION);
  tft.fillScreen(0xFFFF);
  tft.setFont(nullptr);
  tft.setTextSize(1);
  tft.setTextColor(0xF800);
  tft.setCursor(32, 60);
  tft.print("QR text too long");
  dotBg = 0xFFFF;
}

// ===================== RENDER THE CONTENT =====================
void renderContent() {
#if ARDUINOJSON_VERSION_MAJOR >= 7
  JsonDocument doc;
#else
  DynamicJsonDocument doc(1536);
#endif
  if (deserializeJson(doc, contentJson)) return;

  Theme t = themeFor(doc["theme"] | "brand");
  String layout = doc["layout"] | "standard";
  String title = asciiOnly(doc["title"] | "");
  String message = asciiOnly(doc["message"] | "");
  String footer = asciiOnly(doc["footer"] | "");
  String qrText = doc["qr"] | "";
  bool showLogo = doc["show_logo"] | true;
  setBrightness(doc["brightness"] | 100);
  offlineShown = false;

  // Payment layouts (need a QR); a long QR in the standard layout uses the side layout
  if (qrText.length() && layout == "qr_portrait") {
    if (!renderQrPortrait(t, title, message, footer, qrText)) showQrError();
    return;
  }
  if (qrText.length() && (layout == "qr_side" || qrText.length() > QR_INLINE_MAX)) {
    if (!renderQrSide(t, title, message, footer, qrText, showLogo)) showQrError();
    return;
  }

  tft.setRotation(TFT_ROTATION);
  tft.fillScreen(t.bg);
  dotBg = title.length() ? t.header : t.bg;
  int top = 0, bottom = H();

  if (title.length()) {
    tft.fillRect(0, 0, W(), 24, t.header);
    tft.setFont(&FreeSansBold9pt7b);
    tft.setTextColor(t.headerText);
    String s = title;
    while (textWidth(s) > W() - 8 && s.length() > 1) s.remove(s.length() - 1);
    tft.setCursor((W() - textWidth(s)) / 2, 17);
    tft.print(s);
    tft.setFont(nullptr);
    top = 24;
  }
  if (footer.length()) {
    bottom = H() - 13;
    tft.drawFastHLine(6, bottom, W() - 12, t.muted);
    tft.setTextSize(1);
    tft.setTextColor(t.muted);
    String s = footer.substring(0, W() / 6);
    tft.setCursor((W() - (int)s.length() * 6) / 2, bottom + 3);
    tft.print(s);
  }

  int bodyY = top + 3, bodyH = bottom - bodyY - 3;
  int textX = 6, textW = W() - 12;

  if (qrText.length()) {
    int size = min(bodyH, 84);
    int qx = W() - size - 4;
    int drawn = encodeQr(qrText, 5) ? drawEncodedQr(qx, bodyY + (bodyH - size) / 2, size, 2) : 0;
    if (drawn) {
      textW = qx - textX - 4;
    } else { // does not fit next to the message
      if (!renderQrSide(t, title, message, footer, qrText, showLogo)) showQrError();
      return;
    }
  } else if (showLogo) {
    drawLogo(6, bodyY + (bodyH - STAND_LOGO_H) / 2, t.bg);
    textX = 6 + STAND_LOGO_W + 6;
    textW = W() - textX - 6;
  }
  drawMessage(message, textX, bodyY, textW, bodyH, t.text);
}

// Plain information screen (no content yet / not registered)
void showInfo(const char* l1, const char* l2, const char* l3 = "") {
  tft.setRotation(TFT_ROTATION);
  tft.fillScreen(0x0841);
  drawLogo((W() - STAND_LOGO_W) / 2, 8, 0x0841);
  tft.setTextSize(1);
  const char* lines[3] = { l1, l2, l3 };
  for (int i = 0; i < 3; i++) {
    tft.setTextColor(i == 0 ? 0xFFFF : 0x9CF3);
    tft.setCursor((W() - (int)strlen(lines[i]) * 6) / 2, 60 + i * 14);
    tft.print(lines[i]);
  }
}

// ===================== SERVER =====================
String apiUrl(const String& path) {
  String b = FLAPMAIN_SERVER;
  while (b.endsWith("/")) b.remove(b.length() - 1);
  return b + path;
}

void pollServer() {
  WiFiClientSecure secure;
  WiFiClient plain;
  HTTPClient http;
  String url = apiUrl("/v1/stands/poll?device_id=" + String(FLAPMAIN_DEVICE_ID) + "&v=" + String(shownVersion));
  bool ok = url.startsWith("https") ? (secure.setInsecure(), http.begin(secure, url)) : http.begin(plain, url);
  if (!ok) return;
  http.addHeader("X-Device-Key", FLAPMAIN_DEVICE_KEY);
  http.setTimeout(5000);
  int code = http.GET();
  String body = code == 200 ? http.getString() : "";
  http.end();

  if (code != 200) {
    static unsigned long lastWarn = 0;
    if (millis() - lastWarn > 30000) {
      lastWarn = millis();
      if (code == 401) Serial.println("[STAND] Server refused the device key (use this stand's own key)");
      else if (code == 404) Serial.println("[STAND] Not registered: add it in the dashboard as device type dynamic_stand");
      else if (code == 403) Serial.println("[STAND] Stand is not active: activate it on the Devices page");
      else Serial.printf("[STAND] Poll failed: HTTP %d\n", code);
    }
    if (shownVersion == 0) {
      if (code == 404) showInfo("Not registered", "Add device type", "dynamic_stand");
      else if (code == 403) showInfo("Stand not active", "Activate it on the", "Devices page");
      else if (code == 401) showInfo("Wrong device key", "Check config.h");
    }
    return;
  }
  lastPollOk = millis();

#if ARDUINOJSON_VERSION_MAJOR >= 7
  JsonDocument doc;
#else
  DynamicJsonDocument doc(2048);
#endif
  if (deserializeJson(doc, body)) { Serial.println("[STAND] Bad JSON from server"); return; }
  if (!(doc["changed"] | false)) {
    if (offlineShown) renderContent(); // back online: clear the red dot
    return;
  }

  String content;
  serializeJson(doc["content"], content);
  long version = doc["version"] | 0L;
  Serial.printf("[STAND] New content v%ld\n", version);
  contentJson = content;
  shownVersion = version;
  prefs.putString("content", contentJson);
  prefs.putLong("version", shownVersion);
  renderContent();
}

// ===================== SETUP / LOOP =====================
void setup() {
  Serial.begin(115200);
  delay(100);
  Serial.printf("\n=== FlapMain Dynamic Stand v%s (%s) ===\n", FLAP_FW_VERSION, FLAPMAIN_DEVICE_ID);

  tft.initR(TFT_TAB);
  tft.setSPISpeed(27000000);
  tft.setRotation(TFT_ROTATION);
  tft.setTextWrap(false);
  setBrightness(100);

  // Last content from flash: shown immediately, even without Wi-Fi
  prefs.begin("stand", false);
  contentJson = prefs.getString("content", "");
  shownVersion = contentJson.length() ? prefs.getLong("version", 0) : 0;
  if (shownVersion > 0) {
    Serial.printf("[STAND] Showing saved content v%ld\n", shownVersion);
    renderContent();
  } else {
    showInfo("Flap Dynamic Stand", "Connecting to Wi-Fi...", WIFI_SSID);
  }

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  FlapOta::begin(FLAPMAIN_SERVER, FLAPMAIN_DEVICE_ID, FLAPMAIN_DEVICE_KEY);
}

void loop() {
  if (WiFi.status() == WL_CONNECTED) {
    static bool announced = false;
    if (!announced) { announced = true; Serial.printf("[Wi-Fi] Connected, IP %s\n", WiFi.localIP().toString().c_str()); }
    if (millis() - lastPoll >= STAND_POLL_MS || lastPoll == 0) {
      lastPoll = millis();
      pollServer();
    }
    FlapOta::loop();
  }

  // Red dot when the server has not answered for 30 s (content stays on screen)
  bool offline = millis() - lastPollOk > 30000 && millis() > 30000;
  if (offline && !offlineShown && shownVersion > 0) {
    drawOfflineDot(true, dotBg);
    offlineShown = true;
  }
  delay(20);
}
