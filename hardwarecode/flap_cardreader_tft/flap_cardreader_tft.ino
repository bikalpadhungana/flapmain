/*
 * FlapMain IoT — NFC Card Reader Terminal (1.8" colour TFT version)
 * ESP8266 / NodeMCU + RC522 + 1.8" ST7735 TFT (128x160, SPI)
 *
 * Same behaviour as flap_cardreader (1.3" OLED): cards and "phone as Flap card" taps are
 * sent to the FlapMain server, the result is shown on the screen, OTA from the dashboard.
 *
 * Business screen (firmware 1.3.0+, set in the FlapMain dashboard or Flap): theme, idle title
 * and line, business logo, clock / date, welcome / denied wording, cardholder photo. The reader
 * checks for changes every READER_POLL_MS while idle and keeps the last screen and logo in
 * flash (LittleFS; Tools > Flash Size must include a filesystem, e.g. "4MB (FS:2MB ...)").
 *
 * Setup: copy config.h.example to config.h in this folder and fill it in.
 * Libraries: MFRC522, ArduinoJson, Adafruit GFX Library, Adafruit ST7735 and ST7789 Library
 *
 * WIRING (NodeMCU) — every wire on its own pin, nothing shared:
 *
 *   1.8" TFT (ST7735)              RC522
 *   VCC   -> 3V3                   3.3V -> 3V3   (never 5V)
 *   GND   -> GND                   GND  -> GND
 *   SCK   -> D1 (GPIO5)            SCK  -> D5 (GPIO14)
 *   SDA   -> D2 (GPIO4)            MOSI -> D7 (GPIO13)
 *   A0/DC -> D4 (GPIO2)            MISO -> D6 (GPIO12)
 *   RESET -> D0 (GPIO16)           SDA  -> D8 (GPIO15)  (chip select)
 *   CS    -> GND                   RST  -> D3 (GPIO0)
 *   LED   -> 3V3                   IRQ  -> not connected
 *
 *  (The TFT's "SDA" pin is its SPI data line, not I2C. CS goes to GND because the TFT is the
 *  only chip on its own wires, which frees D0 for RESET.)
 *  At boot the screen flashes red, green, blue. If it stays white, the TFT is not getting
 *  commands: check SCK/SDA/A0/RESET wires and the Serial log for the pin map.
 *  The TFT is driven by software SPI on D1/D2, so the RC522 has the hardware SPI bus
 *  (D5/D6/D7) to itself. The ESP8266 has only one hardware SPI bus, so software SPI
 *  is the only way to give the display its own wires; full-screen redraws are a bit slower.
 *
 *  Optional faster mode: #define TFT_SHARED_SPI 1 in config.h and wire the TFT
 *  SCK -> D5, SDA -> D7, CS -> D2, A0/DC -> D1, RESET -> D0 (shares the bus with the
 *  RC522; the CS pins D2 / D8 pick which chip listens).
 */

#include <SPI.h>
#include <MFRC522.h>
#include <ESP8266WiFi.h>
#include <ESP8266HTTPClient.h>
#include <WiFiClientSecure.h>
#include <ArduinoJson.h>
#include <Adafruit_GFX.h>
#include <Adafruit_ST7735.h>
#include <Ticker.h>
#include <LittleFS.h>
#include <time.h>
#include "flap_logo.h"   // Flap logo bitmaps for the boot splash (RGB565, in flash)
#include "reader_logo.h" // Flap logo 56x56 with alpha, blended onto any theme
#include "flap_icon.h" // white wing + flapping frames (gen_flap_icon.py)

// ===================== CONFIGURATION =====================
#if __has_include("config.h")
#include "config.h"
#else
#error "Copy config.h.example to config.h in this folder and fill in Wi-Fi, server, device ID and key"
#endif

// Two config.h formats work:
//  - new (config.h.example): only #defines, incl. WIFI_PASSWORD
//  - old (copied from flap_cardreader): const char* WIFI_SSID / WIFI_PASS / BUSINESS_ID /
//    TAP_URL / PING_URL / REGISTER_URL variables
#if defined(WIFI_PASSWORD)
  #define FLAP_OLD_CONFIG 0
  #define FLAP_WIFI_PASS WIFI_PASSWORD
  #ifndef BUSINESS_ID
  #define BUSINESS_ID "default_org"
  #endif
#else
  #define FLAP_OLD_CONFIG 1
  #define FLAP_WIFI_PASS WIFI_PASS
#endif

// ---- Firmware version & OTA updates from the dashboard (Firmware page) ----
// Bump FLAP_FW_VERSION for every build you upload, or the device sees no update.
#ifndef FLAP_FW_VERSION
#define FLAP_FW_VERSION "1.3.1"
#endif
#define FLAP_OTA_BOARD "flap_cardreader_tft"
#include "flap_ota.h"

#if !FLAP_OLD_CONFIG // the old config.h already declares these
const char* TAP_URL      = FLAPMAIN_SERVER "/api/device/tap";
const char* PING_URL     = FLAPMAIN_SERVER "/api/device/ping";
const char* REGISTER_URL = FLAPMAIN_SERVER "/api/tags/lookup";
#endif

// ===================== HARDWARE PINS =====================
#ifndef TFT_SHARED_SPI
#define TFT_SHARED_SPI 0
#endif
#if TFT_SHARED_SPI
  // TFT on the hardware SPI bus together with the RC522 (D5 SCK, D7 MOSI)
  #ifndef TFT_CS
  #define TFT_CS   4    // D2
  #endif
  #ifndef TFT_DC
  #define TFT_DC   5    // D1
  #endif
  #ifndef TFT_RST
  #define TFT_RST  16   // D0
  #endif
#else
  // TFT on its own pins (software SPI)
  #ifndef TFT_SCLK
  #define TFT_SCLK 5    // D1
  #endif
  #ifndef TFT_MOSI
  #define TFT_MOSI 4    // D2
  #endif
  #ifndef TFT_DC
  #define TFT_DC   2    // D4
  #endif
  #ifndef TFT_CS
  #define TFT_CS   -1   // CS wired to GND (TFT alone on these wires)
  #endif
  #ifndef TFT_RST
  #define TFT_RST  16   // D0
  #endif
#endif
// Red-PCB 1.8" modules are usually BLACKTAB. If colours are swapped (red<->blue) or there is
// a line of noise at one edge, set TFT_TAB to INITR_GREENTAB or INITR_REDTAB in config.h.
#ifndef TFT_TAB
#define TFT_TAB  INITR_BLACKTAB
#endif
#ifndef TFT_ROTATION
#define TFT_ROTATION 1 // landscape 160x128; use 3 to turn it upside down
#endif

#define RST_PIN  0    // D3  (RC522 RST)
#define SS_PIN   15   // D8  (RC522 SDA/SS)

#if TFT_SHARED_SPI
Adafruit_ST7735 tft(TFT_CS, TFT_DC, TFT_RST);                     // hardware SPI (shared)
#else
Adafruit_ST7735 tft(TFT_CS, TFT_DC, TFT_MOSI, TFT_SCLK, TFT_RST); // software SPI (own pins)
#endif
MFRC522 mfrc522(SS_PIN, RST_PIN);

// ===================== COOLDOWN & DEBOUNCE =====================
const unsigned long COOLDOWN_MS = 3000;
unsigned long lastSendTime = 0;
String lastUid = "";

#ifndef READER_POLL_MS
#define READER_POLL_MS 30000UL     // check for a new business screen while idle
#endif
#ifndef READER_TZ
#define READER_TZ "<+0545>-5:45" // Nepal (UTC+5:45) for the clock / date
#endif

// Theme colours (same as the dynamic stand). Declared before the first function.
struct Theme { uint16_t bg, text, muted, header, headerText; };

// Phone-as-Flap-card types. They must be declared before the first function: the
// Arduino IDE puts its generated function prototypes there.
enum PhoneResult { PHONE_OK, PHONE_NOT_FLAP, PHONE_COMM_ERROR };

struct PhoneTap {
  String pid;
  String challenge; // 32 hex chars
  uint32_t ctr;
  String mac;       // 32 hex chars
};

// ===================== COLOURS (RGB565) =====================
#define C_BG      0x0841  // near-black navy
#define C_PANEL   0x18E3  // dark grey
#define C_TEXT    0xFFFF
#define C_MUTED   0x9CF3  // light grey
#define C_BRAND   0x2A99  // Flap blue
#define C_OK      0x05E0  // green
#define C_WARN    0xFC60  // orange
#define C_BAD     0xD8A3  // red
#define C_DEFECT  0xA81F  // purple
#define C_ACCENT  0x07FF  // cyan

const int HEADER_H = 26;

// ---- Business screen (from GET /v1/readers/poll) ----
Theme theme = { 0x0841, 0xFFFF, 0x9CF3, 0x2A99, 0xFFFF }; // "dark", the look before 1.3.0
String scrTitle = "FLAP Reader", scrLine = "Tap your card or phone";
String scrWelcome = "Welcome!", scrDenied = "Not verified";
bool scrShowLogo = true, scrShowPhoto = true, wClock = false, wDate = false;
long screenVersion = 0;            // 0 = nothing from the server yet
unsigned long lastScreenPoll = 0;
bool screenPolled = false, fsOk = false, idleShown = false;

// Business logo (max 48x48, RGB565 + optional alpha), cached in LittleFS
const int BIZ_LOGO_MAX = 48;
uint16_t bizLogoPx[BIZ_LOGO_MAX * BIZ_LOGO_MAX];
uint8_t bizLogoA[BIZ_LOGO_MAX * BIZ_LOGO_MAX];
int bizLogoW = 0, bizLogoH = 0;
bool bizLogoHasAlpha = false;
String bizLogoId = "";

// ===================== DISPLAY HELPERS =====================
int W() { return tft.width(); }
int H() { return tft.height(); }

// Print s centred at y, cut to what fits the screen width.
void centerText(String s, int y, uint8_t size, uint16_t color, uint16_t bg) {
  int maxChars = W() / (6 * size);
  if ((int)s.length() > maxChars) s = s.substring(0, maxChars);
  tft.setTextSize(size);
  tft.setTextColor(color, bg);
  int w = s.length() * 6 * size - size; // built-in font: 6 px per char incl. spacing
  tft.setCursor(max(0, (W() - w) / 2), y);
  tft.print(s);
}

void drawHeader(const String& title, uint16_t bg) {
  tft.fillRect(0, 0, W(), HEADER_H, bg);
  centerText(title, 6, 2, C_TEXT, bg);
}

// Keep in sync with themeFor() in flap_dynamic_stand and THEMES in the dashboard
Theme themeFor(const String& name) {
  if (name == "light") return { 0xFFFF, 0x18E3, 0x6B4D, 0x2A99, 0xFFFF };
  if (name == "brand") return { 0x23B6, 0xFFFF, 0xC67F, 0x1A71, 0xFFFF };
  if (name == "warm")  return { 0x2104, 0xFFFF, 0xC618, 0xFC60, 0x0000 };
  if (name == "green") return { 0x0841, 0xFFFF, 0x9CF3, 0x05E0, 0xFFFF };
  return { 0x0841, 0xFFFF, 0x9CF3, 0x2A99, 0xFFFF };   // "dark"
}

bool timeSynced() { return time(nullptr) > 1600000000; }

// Footer: Wi-Fi dot + clock / date (when chosen) or the IP address
void drawFooter() {
  tft.fillRect(0, H() - 14, W(), 14, theme.header);
  bool up = WiFi.status() == WL_CONNECTED;
  tft.fillCircle(7, H() - 7, 3, up ? C_OK : C_BAD);
  tft.setTextSize(1);
  tft.setTextColor(theme.headerText, theme.header);
  String text;
  if (wClock || wDate) {
    static const char* DAYS[] = { "Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat" };
    static const char* MONTHS[] = { "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec" };
    char clock[8] = "--:--", date[16] = "";
    if (timeSynced()) {
      time_t now = time(nullptr);
      struct tm t;
      localtime_r(&now, &t);
      snprintf(clock, sizeof(clock), "%02d:%02d", t.tm_hour, t.tm_min);
      snprintf(date, sizeof(date), "%s %d %s", DAYS[t.tm_wday], t.tm_mday, MONTHS[t.tm_mon]);
    }
    text = String(wClock ? clock : "") + (wClock && wDate && date[0] ? "  " : "") + (wDate ? date : "");
    tft.setCursor((W() - (int)text.length() * 6) / 2, H() - 10);
  } else {
    text = up ? WiFi.localIP().toString() : String("Wi-Fi offline");
    tft.setCursor(14, H() - 10);
  }
  tft.print(text);
}

// Send pixels to the TFT (after setAddrWindow). With the TFT on its own pins this bit-bangs
// through the GPIO set/clear registers: ~10x faster than the library's software SPI.
#if !TFT_SHARED_SPI
static_assert(TFT_SCLK < 16 && TFT_MOSI < 16, "fast TFT writes need SCK/SDA on GPIO0-15");
void tftPush(const uint16_t* px, int n) {
  const uint32_t sck = 1UL << TFT_SCLK, mosi = 1UL << TFT_MOSI;
  for (int i = 0; i < n; i++) {
    uint16_t v = px[i];
    for (uint16_t m = 0x8000; m; m >>= 1) {
      if (v & m) GPOS = mosi; else GPOC = mosi;
      asm volatile("nop");
      GPOS = sck;
      asm volatile("nop; nop");
      GPOC = sck;
    }
  }
}
#else
void tftPush(const uint16_t* px, int n) { tft.writePixels((uint16_t*)px, n); }
#endif

// Draw an RGB565 bitmap from flash one row at a time: one address window for the whole
// image instead of one per pixel (much faster, especially with software SPI).
void drawLogo(const uint16_t* img, int w, int h, int x, int y) {
  uint16_t row[96];
  if (w > 96) return;
  tft.startWrite();
  tft.setAddrWindow(x, y, w, h);
  for (int r = 0; r < h; r++) {
    for (int c = 0; c < w; c++) row[c] = pgm_read_word(img + r * w + c);
    tftPush(row, w);
    yield();
  }
  tft.endWrite();
}

uint16_t blend565a(uint16_t bg, uint16_t fg, uint8_t a /*0..255*/) {
  int r = ((bg >> 11) * (255 - a) + (fg >> 11) * a) / 255;
  int g = (((bg >> 5) & 63) * (255 - a) + ((fg >> 5) & 63) * a) / 255;
  int b = ((bg & 31) * (255 - a) + (fg & 31) * a) / 255;
  return (r << 11) | (g << 5) | b;
}

// Size the logo is drawn at in a box: never enlarged, keeps its shape
void brandLogoSize(int boxW, int boxH, int& w, int& h) {
  bool biz = bizLogoId.length() > 0;
  w = biz ? bizLogoW : READER_LOGO_W; h = biz ? bizLogoH : READER_LOGO_H;
  if (w > boxW) { h = h * boxW / w; w = boxW; }
  if (h > boxH) { w = w * boxH / h; h = boxH; }
}

// Business logo if one was uploaded, otherwise the Flap logo, blended onto bg and centred in
// the box (scaled down by nearest pixel when needed). Returns the drawn height.
int drawBrandLogo(int x, int y, int boxW, int boxH, uint16_t bg) {
  bool biz = bizLogoId.length() > 0;
  int lw = biz ? bizLogoW : READER_LOGO_W, lh = biz ? bizLogoH : READER_LOGO_H;
  int w, h;
  brandLogoSize(boxW, boxH, w, h);
  if (w < 4 || h < 4) return 0;
  uint16_t row[READER_LOGO_W];
  tft.startWrite();
  tft.setAddrWindow(x + (boxW - w) / 2, y + (boxH - h) / 2, w, h);
  for (int r = 0; r < h; r++) {
    int sr = r * lh / h;
    for (int c = 0; c < w; c++) {
      int i = sr * lw + c * lw / w;
      if (biz) {
        row[c] = bizLogoHasAlpha ? blend565a(bg, bizLogoPx[i], bizLogoA[i]) : bizLogoPx[i];
      } else {
        uint8_t b = pgm_read_byte(&READER_LOGO_A[i >> 1]);
        uint8_t a4 = (i & 1) ? (b & 0x0F) : (b >> 4);
        row[c] = blend565a(bg, pgm_read_word(&READER_LOGO[i]), a4 * 17);
      }
    }
    tftPush(row, w);
  }
  tft.endWrite();
  return h;
}

// Print s centred in [x, x+w) at y (built-in font), cut to fit
void centerTextIn(String s, int x, int w, int y, uint8_t size, uint16_t color, uint16_t bg) {
  int maxChars = w / (6 * size);
  if ((int)s.length() > maxChars) s = s.substring(0, maxChars);
  tft.setTextSize(size);
  tft.setTextColor(color, bg);
  tft.setCursor(x + max(0, (w - (int)s.length() * 6 * size + size) / 2), y);
  tft.print(s);
}

// Boot splash: big logo, name and firmware version
void showSplash() {
  tft.fillScreen(C_BG);
  drawLogo(LOGO_BIG, LOGO_BIG_W, LOGO_BIG_H, (W() - LOGO_BIG_W) / 2, 4);
  centerText("FLAP Reader", 98, 2, C_TEXT, C_BG);
  centerText("v" FLAP_FW_VERSION, 117, 1, C_MUTED, C_BG);
}

// Ready / idle screen: the business's theme, logo, title, line and clock / date
void showReadyScreen() {
  idleShown = true;
  tft.fillScreen(theme.bg);
  int y = 6;
  if (scrShowLogo) {
    int lw, lh;
    brandLogoSize(56, 56, lw, lh);
    drawBrandLogo((W() - 56) / 2, 4, 56, 56, theme.bg);
    y = 4 + 56 + 4;
  } else {
    y = 28;
  }
  uint8_t ts = scrTitle.length() <= 13 ? 2 : 1;
  if (scrTitle.length()) { centerText(scrTitle, y, ts, theme.text, theme.bg); y += ts == 2 ? 22 : 14; }
  // the line wraps onto two rows of 26 characters
  String line = scrLine;
  if (line.length() > 26) {
    int cut = line.lastIndexOf(' ', 26);
    if (cut < 10) cut = 26;
    centerText(line.substring(0, cut), y, 1, theme.muted, theme.bg);
    centerText(line.substring(cut + (line[cut] == ' ' ? 1 : 0)), y + 11, 1, theme.muted, theme.bg);
  } else if (line.length()) {
    centerText(line, y, 1, theme.muted, theme.bg);
  }
  drawFooter();
}

// ===================== FLAPPING WING (shown while working) =====================
// The white wing from the logo beats about its root. Frames are drawn from a Ticker, which
// runs whenever the main code waits (HTTPS request, phone exchange), so the wing keeps
// moving the whole time the reader is busy.
#ifndef FLAP_ICON_COLOR
#define FLAP_ICON_COLOR 0xFFFF // white
#endif
const int FLAP_X = (160 - FLAP_WIN_W) / 2, FLAP_Y = 12, FLAP_TEXT_Y = 86;
const uint32_t FLAP_FRAME_MS = 70;

Ticker flapTicker;
volatile bool flapRunning = false;
uint8_t flapFrame = 0;
uint16_t flapPal[16]; // C_BG -> FLAP_ICON_COLOR in 16 steps (anti-aliased edges)

uint16_t blend565(uint16_t a, uint16_t b, int t /*0..15*/) {
  int r = ((a >> 11) * (15 - t) + (b >> 11) * t) / 15;
  int g = (((a >> 5) & 63) * (15 - t) + ((b >> 5) & 63) * t) / 15;
  int bl = ((a & 31) * (15 - t) + (b & 31) * t) / 15;
  return (r << 11) | (g << 5) | bl;
}

// Inverse mapping: for each window pixel find the icon pixel (rotate + unsquash about the root).
// Integer maths only; no yield()/delay() here because it also runs from the Ticker.
void drawFlapFrame(uint8_t f) {
  uint16_t row[FLAP_WIN_W];
  const int32_t c = (int16_t)pgm_read_word(&FLAP_TABLE[f][0]);
  const int32_t sn = (int16_t)pgm_read_word(&FLAP_TABLE[f][1]);
  const int32_t inv = (int16_t)pgm_read_word(&FLAP_TABLE[f][2]);
  tft.startWrite();
  tft.setAddrWindow(FLAP_X, FLAP_Y, FLAP_WIN_W, FLAP_WIN_H);
  for (int wy = 0; wy < FLAP_WIN_H; wy++) {
    const int32_t dy = wy - FLAP_WIN_PY, dx0 = -FLAP_WIN_PX;
    int32_t sx = c * dx0 + sn * dy;
    int32_t sy = -sn * dx0 + c * dy;
    for (int wx = 0; wx < FLAP_WIN_W; wx++) {
      const int32_t ix = (sx >> 10) + ICON_PX;
      const int32_t iy = ((sy * inv) >> 20) + ICON_PY;
      uint16_t col = C_BG;
      if (ix >= 0 && ix < ICON_W && iy >= 0 && iy < ICON_H) {
        const int32_t i = iy * ICON_W + ix;
        const uint8_t b = pgm_read_byte(&ICON_ALPHA[i >> 1]);
        col = flapPal[(i & 1) ? (b & 0x0F) : (b >> 4)];
      }
      row[wx] = col;
      sx += c;
      sy -= sn;
    }
    tftPush(row, FLAP_WIN_W);
  }
  tft.endWrite();
}

void flapTick() {
  if (!flapRunning) return;
  flapFrame = (flapFrame + 1) % FLAP_FRAMES;
  drawFlapFrame(flapFrame);
}

void setFlapText(const char* text) {
  tft.fillRect(0, FLAP_TEXT_Y, W(), 12, C_BG);
  centerText(text, FLAP_TEXT_Y + 2, 1, C_ACCENT, C_BG);
}

// Busy screen with the flapping wing; keeps animating until stopFlap()
void startFlap(const char* text) {
  if (!flapRunning) {
    for (int t = 0; t < 16; t++) flapPal[t] = blend565(C_BG, FLAP_ICON_COLOR, t);
    idleShown = false;
    tft.fillScreen(C_BG);
    drawFooter();
    flapFrame = 0;
    drawFlapFrame(0);
    flapRunning = true;
    flapTicker.attach_ms(FLAP_FRAME_MS, flapTick);
  }
  setFlapText(text);
}

void stopFlap() {
  flapTicker.detach();
  flapRunning = false;
}

// Result screen: coloured header by status (business wording for welcome / denied, optional
// logo), three info lines from the server; with photoSlot the cardholder photo goes left.
const int PHOTO_X = 6, PHOTO_Y = 42, PHOTO_BOX = 64;
void showResult(const String& status, const String& line1, const String& line2, const String& line3,
                uint16_t* barColor = nullptr, bool photoSlot = false) {
  idleShown = false;
  uint16_t color; String title;
  if (status == "ok" || status == "success")          { color = C_OK;     title = scrWelcome; }
  else if (status == "unknown")                       { color = C_WARN;   title = "Unknown"; }
  else if (status == "lost")                          { color = C_BAD;    title = "CARD LOST"; }
  else if (status == "denied")                        { color = C_BAD;    title = scrDenied; }
  else if (status == "defect" || status == "defective") { color = C_DEFECT; title = "DEFECT"; }
  else                                                { color = C_BAD;    title = "Error"; }
  if (barColor) *barColor = color;

  tft.fillScreen(theme.bg);
  tft.fillRect(0, 0, W(), 34, color);
  int tx = 0, tw = W();
  if (scrShowLogo) { drawBrandLogo(4, 4, 26, 26, color); tx = 32; tw = W() - 34; }
  centerTextIn(title, tx, tw, (int)title.length() * 12 <= tw ? 10 : 13, (int)title.length() * 12 <= tw ? 2 : 1, C_TEXT, color);

  if (photoSlot) {
    tft.drawRect(PHOTO_X - 1, PHOTO_Y - 1, PHOTO_BOX + 2, PHOTO_BOX + 2, theme.muted); // photo frame
    int x = PHOTO_X + PHOTO_BOX + 6, w = W() - x - 2;
    if (line1.length() && (int)line1.length() * 12 <= w) centerTextIn(line1, x, w, 48, 2, theme.text, theme.bg);
    else centerTextIn(line1, x, w, 52, 1, theme.text, theme.bg);
    centerTextIn(line2, x, w, 74, 1, theme.muted, theme.bg);
    centerTextIn(line3, x, w, 90, 1, theme.muted, theme.bg);
    return;
  }
  // Big first line (usually the name) if it fits at size 2, otherwise normal size
  if (line1.length() && (int)line1.length() <= W() / 12) centerText(line1, 46, 2, theme.text, theme.bg);
  else if (line1.length()) centerText(line1, 50, 1, theme.text, theme.bg);
  if (line2.length()) centerText(line2, 72, 1, theme.muted, theme.bg);
  if (line3.length()) centerText(line3, 88, 1, theme.muted, theme.bg);
}

// Keep the result on screen for ms, with a bar along the bottom that runs out
void holdWithBar(unsigned long ms, uint16_t color) {
  const int y = H() - 6;
  tft.fillRect(0, y, W(), 6, color);
  unsigned long start = millis();
  int drawn = W();
  while (millis() - start < ms) {
    int left = W() - (int)((millis() - start) * W() / ms);
    if (left < drawn) { tft.fillRect(left, y, drawn - left, 6, theme.bg == C_PANEL ? C_BG : C_PANEL); drawn = left; }
    delay(20);
  }
}

// Centred message helper (boot / status messages)
void showMsg(const char* msg, int ms = 1500, uint16_t color = C_TEXT) {
  tft.fillRect(0, HEADER_H, W(), H() - HEADER_H - 14, C_BG);
  centerText(msg, 62, 1, color, C_BG);
  delay(ms);
}

// ===================== HTTP POST HELPER =====================
// Supports HTTP & HTTPS with status code checking and error sanitization
String httpPost(const char* url, const String& payload) {
  HTTPClient http;
  WiFiClientSecure secureClient;
  WiFiClient plainClient;

  if (String(url).startsWith("https")) {
    secureClient.setInsecure();
    if (!http.begin(secureClient, url)) { Serial.println("[HTTP] begin() failed: " + String(url)); return ""; }
  } else {
    if (!http.begin(plainClient, url)) { Serial.println("[HTTP] begin() failed: " + String(url)); return ""; }
  }

  http.addHeader("Content-Type", "application/json");
  http.addHeader("x-device-key", FLAPMAIN_DEVICE_KEY);
  http.setTimeout(8000);

  int code = http.POST(payload);
  String body = "";

  if (code > 0) {
    body = http.getString();
    Serial.printf("[HTTP] %d -> %s\n", code, body.c_str());
    if (body.startsWith("<")) {
      body = "{\"status\":\"error\",\"display\":{\"line1\":\"HTML Response\",\"line2\":\"Server Error HTML\",\"line3\":\"Check API URL\"}}";
    } else if (code == 401) {
      body = "{\"status\":\"error\",\"display\":{\"line1\":\"HTTP 401\",\"line2\":\"Invalid API Key\",\"line3\":\"Check config.h\"}}";
    } else if (code == 403) {
      body = "{\"status\":\"error\",\"display\":{\"line1\":\"HTTP 403\",\"line2\":\"Device Pending\",\"line3\":\"Activate on Panel\"}}";
    } else if (code == 404) {
      body = "{\"status\":\"error\",\"display\":{\"line1\":\"HTTP 404\",\"line2\":\"Endpoint 404\",\"line3\":\"Check TAP_URL\"}}";
    } else if (code >= 500) {
      body = "{\"status\":\"error\",\"display\":{\"line1\":\"HTTP " + String(code) + "\",\"line2\":\"Server Error\",\"line3\":\"Try again later\"}}";
    }
  } else {
    Serial.println("[HTTP] error: " + http.errorToString(code));
  }

  http.end();
  return body;
}

// ===================== BUSINESS SCREEN, LOGO, PHOTO =====================
String readerUrl(const String& path) {
  String b = FLAPMAIN_SERVER;
  while (b.endsWith("/")) b.remove(b.length() - 1);
  return b + path + (path.indexOf('?') < 0 ? "?" : "&") + "device_id=" + String(FLAPMAIN_DEVICE_ID);
}

// GET with the device key on a client that stays alive while the caller reads the body
bool beginGet(HTTPClient& http, WiFiClient& plain, WiFiClientSecure& secure, const String& url) {
  bool ok;
  // default TLS buffers: smaller ones break when the server sends large TLS records
  if (url.startsWith("https")) { secure.setInsecure(); ok = http.begin(secure, url); }
  else ok = http.begin(plain, url);
  if (!ok) return false;
  // Close the TLS session when done: an ESP8266 has RAM for only one at a time
  http.setReuse(false);
  http.addHeader("X-Device-Key", FLAPMAIN_DEVICE_KEY);
  http.setTimeout(6000);
  return true;
}

// Read exactly n bytes from the response body (false on timeout)
bool readBody(HTTPClient& http, uint8_t* dst, size_t n) {
  WiFiClient* stream = http.getStreamPtr();
  size_t got = 0;
  unsigned long start = millis();
  while (got < n && millis() - start < 6000) {
    int a = stream->available();
    if (a > 0) got += stream->readBytes(dst + got, min((size_t)a, n - got));
    else delay(2);
  }
  return got == n;
}

// Apply a screen JSON ({ theme, title, line, show_logo, widgets, welcome, denied, show_photo })
void applyScreen(const String& json) {
#if ARDUINOJSON_VERSION_MAJOR >= 7
  JsonDocument d;
#else
  DynamicJsonDocument d(1024);
#endif
  if (deserializeJson(d, json)) return;
  theme = themeFor(d["theme"] | "dark");
  scrTitle = d["title"] | "FLAP Reader";
  scrLine = d["line"] | "";
  scrWelcome = d["welcome"] | "Welcome!";
  scrDenied = d["denied"] | "Not verified";
  scrShowLogo = d["show_logo"] | true;
  scrShowPhoto = d["show_photo"] | true;
  wClock = wDate = false;
  for (JsonVariant w : d["widgets"].as<JsonArray>()) {
    String name = w.as<String>();
    if (name == "clock") wClock = true;
    if (name == "date") wDate = true;
  }
}

// Flash cache (LittleFS): /screen.json = content, /screen.ver = version, /logo.bin = logo
void loadCachedScreen() {
  if (!fsOk) return;
  File f = LittleFS.open("/screen.json", "r");
  if (f) { applyScreen(f.readString()); f.close(); }
  f = LittleFS.open("/screen.ver", "r");
  if (f) { screenVersion = f.readString().toInt(); f.close(); }
  f = LittleFS.open("/logo.bin", "r");
  if (f) {
    // header: w, h, alpha, id length, id; then RGB565 and alpha
    uint8_t hdr[4];
    if (f.read(hdr, 4) == 4 && hdr[0] <= BIZ_LOGO_MAX && hdr[1] <= BIZ_LOGO_MAX && hdr[3] <= 32) {
      char id[33] = { 0 };
      size_t n = (size_t)hdr[0] * hdr[1];
      if (f.read((uint8_t*)id, hdr[3]) == hdr[3] && f.read((uint8_t*)bizLogoPx, n * 2) == n * 2 &&
          (!hdr[2] || f.read(bizLogoA, n) == n)) {
        bizLogoW = hdr[0]; bizLogoH = hdr[1]; bizLogoHasAlpha = hdr[2]; bizLogoId = id;
      }
    }
    f.close();
  }
}

void clearLogo() {
  bizLogoId = "";
  if (fsOk) LittleFS.remove("/logo.bin");
}

// Download the business logo into RAM (and flash); keeps the old one on failure
bool fetchLogo() {
  WiFiClient plain;
  WiFiClientSecure secure;
  HTTPClient http;
  if (!beginGet(http, plain, secure, readerUrl("/v1/readers/logo"))) return false;
  const char* keys[] = { "X-Logo-Id", "X-Logo-W", "X-Logo-H", "X-Logo-Alpha" };
  http.collectHeaders(keys, 4);
  int code = http.GET();
  if (code == 404) { http.end(); clearLogo(); return true; }
  if (code != 200) { Serial.printf("[SCREEN] Logo download failed: HTTP %d\n", code); http.end(); return false; }
  int w = http.header("X-Logo-W").toInt(), h = http.header("X-Logo-H").toInt();
  bool alpha = http.header("X-Logo-Alpha") == "1";
  String id = http.header("X-Logo-Id");
  size_t n = (size_t)w * h;
  if (w < 1 || h < 1 || w > BIZ_LOGO_MAX || h > BIZ_LOGO_MAX || id.length() > 32 ||
      http.getSize() != (int)(n * 2 + (alpha ? n : 0))) {
    Serial.println("[SCREEN] Logo has an unexpected size");
    http.end();
    return false;
  }
  bool ok = readBody(http, (uint8_t*)bizLogoPx, n * 2) && (!alpha || readBody(http, bizLogoA, n));
  http.end();
  if (!ok) { bizLogoId = ""; Serial.println("[SCREEN] Logo download incomplete"); return false; }
  bizLogoW = w; bizLogoH = h; bizLogoHasAlpha = alpha; bizLogoId = id;
  if (fsOk) {
    File f = LittleFS.open("/logo.bin", "w");
    if (f) {
      uint8_t hdr[4] = { (uint8_t)w, (uint8_t)h, (uint8_t)alpha, (uint8_t)id.length() };
      f.write(hdr, 4);
      f.write((const uint8_t*)id.c_str(), id.length());
      f.write((const uint8_t*)bizLogoPx, n * 2);
      if (alpha) f.write(bizLogoA, n);
      f.close();
    }
  }
  Serial.printf("[SCREEN] Business logo %s (%dx%d)\n", id.c_str(), w, h);
  return true;
}

// GET /v1/readers/poll in its own scope, so its TLS memory is freed before the logo download
int getScreenJson(String& body) {
  WiFiClient plain;
  WiFiClientSecure secure;
  HTTPClient http;
  if (!beginGet(http, plain, secure, readerUrl("/v1/readers/poll") + "&v=" + String(screenVersion))) return -1;
  int code = http.GET();
  body = code == 200 ? http.getString() : "";
  http.end();
  return code;
}

// Ask the server for a new business screen (only while idle). Returns true if the screen changed.
bool pollScreen() {
  static String appliedContent;
  String body;
  int code = getScreenJson(body);
  if (code != 200) {
    static bool warned = false;
    if (!warned) { warned = true; Serial.printf("[SCREEN] Screen check failed: HTTP %d (server older than 1.3.0, or reader not active)\n", code); }
    return false;
  }
#if ARDUINOJSON_VERSION_MAJOR >= 7
  JsonDocument d;
#else
  DynamicJsonDocument d(1536);
#endif
  if (deserializeJson(d, body) || !(d["changed"] | false)) return false;
  String content;
  serializeJson(d["content"], content);
  // Text, theme and widgets apply straight away, even if the logo download fails
  bool textChanged = content != appliedContent;
  appliedContent = content;
  applyScreen(content);
  String logoId = d["content"]["logo_id"] | "";
  bool logoOk = true, logoChanged = false;
  if (logoId != bizLogoId) {
    logoChanged = true;
    if (!logoId.length()) clearLogo();
    else logoOk = fetchLogo();
  }
  if (!logoOk) {
    // keep the old version so the next check retries the logo
    Serial.printf("[SCREEN] Logo not downloaded yet (free heap %u), retrying in %lus\n", ESP.getFreeHeap(), READER_POLL_MS / 1000);
    return textChanged;
  }
  screenVersion = d["version"] | 0L;
  if (fsOk) {
    File f = LittleFS.open("/screen.json", "w"); if (f) { f.print(content); f.close(); }
    f = LittleFS.open("/screen.ver", "w"); if (f) { f.print(screenVersion); f.close(); }
  }
  Serial.printf("[SCREEN] New business screen v%ld\n", screenVersion);
  return textChanged || logoChanged;
}

// Stream the cardholder photo (64x64 RGB565 LE) straight onto the screen
bool drawPhoto(const String& id, int x, int y) {
  WiFiClient plain;
  WiFiClientSecure secure;
  HTTPClient http;
  if (!beginGet(http, plain, secure, readerUrl("/v1/readers/photo") + "&id=" + id)) return false;
  const char* keys[] = { "X-Photo-W", "X-Photo-H" };
  http.collectHeaders(keys, 2);
  int code = http.GET();
  int w = http.header("X-Photo-W").toInt(), h = http.header("X-Photo-H").toInt();
  if (code != 200 || w < 1 || h < 1 || w > PHOTO_BOX || h > PHOTO_BOX || http.getSize() != w * h * 2) {
    if (code != 200) Serial.printf("[PHOTO] HTTP %d\n", code);
    http.end();
    return false;
  }
  uint16_t row[PHOTO_BOX];
  bool ok = true;
  tft.startWrite();
  tft.setAddrWindow(x + (PHOTO_BOX - w) / 2, y + (PHOTO_BOX - h) / 2, w, h);
  for (int r = 0; r < h && ok; r++) {
    ok = readBody(http, (uint8_t*)row, w * 2); // little-endian bytes = ESP8266 uint16 order
    if (ok) tftPush(row, w);
  }
  tft.endWrite();
  http.end();
  return ok;
}

// Register device with server on boot
void registerDevice() {
#if ARDUINOJSON_VERSION_MAJOR >= 7
  JsonDocument doc;
#else
  StaticJsonDocument<256> doc;
#endif
  doc["device_id"]    = FLAPMAIN_DEVICE_ID;
  doc["api_key"]      = FLAPMAIN_DEVICE_KEY;
  doc["business_id"]  = BUSINESS_ID;
  doc["device_name"]  = "Flap NFC Reader (TFT)";
  doc["device_type"]  = "nfc_reader";
  doc["firmware_ver"] = FLAP_FW_VERSION;

  String payload;
  serializeJson(doc, payload);

  String resp = httpPost(REGISTER_URL, payload);
  if (resp.length() == 0) { showMsg("Registration failed", 2000, C_BAD); return; }

#if ARDUINOJSON_VERSION_MAJOR >= 7
  JsonDocument r;
#else
  DynamicJsonDocument r(1024);
#endif
  if (!deserializeJson(r, resp)) {
    String bName = r["businessName"] | r["message"] | "unknown";
    showMsg(("Linked: " + bName).c_str(), 2000, C_OK);
  }
}

bool pingServer() {
  HTTPClient http;
  WiFiClientSecure secureClient;
  WiFiClient plainClient;
  if (String(PING_URL).startsWith("https")) {
    secureClient.setInsecure();
    if (!http.begin(secureClient, PING_URL)) return false;
  } else {
    if (!http.begin(plainClient, PING_URL)) return false;
  }
  http.setTimeout(5000);
  int code = http.GET();
  http.end();
  return code >= 200 && code < 300;
}

// ===================== CARD USER PRINT =====================
// Prints the cardholder info the server returned ("user" in the /api/device/tap response).
void printCardUser(const String& uid, JsonVariantConst user) {
  Serial.println(F("=============== CARD TAPPED ==============="));
  Serial.printf("%-14s: %s\n", "uid", uid.c_str());
  JsonObjectConst obj = user.as<JsonObjectConst>();
  if (obj.isNull() || obj.size() == 0) {
    Serial.println(F("No user info returned (unregistered card or Flap server unreachable)"));
  } else {
    for (JsonPairConst kv : obj) {
      Serial.printf("%-14s: ", kv.key().c_str());
      if (kv.value().is<const char*>()) Serial.println(kv.value().as<const char*>());
      else { serializeJson(kv.value(), Serial); Serial.println(); }
    }
  }
  Serial.println(F("==========================================="));
}

// ===================== SETUP =====================
void setup() {
  Serial.begin(115200);
  delay(100);
  Serial.printf("\n[BOOT] Flap NFC Reader (TFT) v%s\n", FLAP_FW_VERSION);

  // Chip selects high before anything talks on SPI
  pinMode(SS_PIN, OUTPUT); digitalWrite(SS_PIN, HIGH);
  if (TFT_CS >= 0) { pinMode(TFT_CS, OUTPUT); digitalWrite(TFT_CS, HIGH); }

  // TFT init
#if TFT_SHARED_SPI
  Serial.printf("[TFT] shared SPI: SCK=GPIO14(D5) SDA=GPIO13(D7) CS=GPIO%d DC=GPIO%d RST=GPIO%d\n", TFT_CS, TFT_DC, TFT_RST);
#else
  Serial.printf("[TFT] own pins: SCK=GPIO%d SDA=GPIO%d DC=GPIO%d RST=GPIO%d CS=%s\n",
                TFT_SCLK, TFT_MOSI, TFT_DC, TFT_RST, TFT_CS < 0 ? "GND" : String(TFT_CS).c_str());
#endif
  tft.initR(TFT_TAB);
#if TFT_SHARED_SPI
  tft.setSPISpeed(20000000); // 20 MHz: reliable with jumper wires shared with the RC522
#endif
  tft.setRotation(TFT_ROTATION);
  tft.setTextWrap(false);
  // Colour test: red, green, blue. White screen = no commands reaching the TFT (wiring).
  // Red and blue swapped = wrong TFT_TAB (try INITR_GREENTAB in config.h).
  const uint16_t testColors[3] = { 0xF800, 0x07E0, 0x001F };
  for (uint16_t c : testColors) { tft.fillScreen(c); delay(250); }
  Serial.println("[TFT] init done (screen should have flashed red, green, blue)");
  showSplash();
  // Business screen + logo from flash (shown on the idle screen even before Wi-Fi is up)
  fsOk = LittleFS.begin();
  if (!fsOk) Serial.println("[SCREEN] No filesystem: pick a Flash Size with FS in Tools to keep the business screen across reboots");
  loadCachedScreen();
  delay(1500);
  tft.fillScreen(C_BG);
  drawHeader("FLAP Reader", C_BRAND);

  // WiFi
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, FLAP_WIFI_PASS);
  Serial.print("[WiFi] connecting");
  tft.fillRect(0, HEADER_H, W(), H() - HEADER_H, C_BG);
  centerText("Connecting Wi-Fi", 50, 1, C_TEXT, C_BG);
  centerText(WIFI_SSID, 64, 1, C_MUTED, C_BG);

  int attempts = 0;
  while (WiFi.status() != WL_CONNECTED && attempts < 30) {
    delay(500);
    Serial.print(".");
    attempts++;
    tft.fillRect(10, 84, W() - 20, 6, C_PANEL);
    tft.fillRect(10, 84, (W() - 20) * attempts / 30, 6, C_ACCENT);
  }

  if (WiFi.status() != WL_CONNECTED) {
    showMsg("Wi-Fi FAILED!", 3000, C_BAD);
  } else {
    Serial.println("\n[WiFi] IP: " + WiFi.localIP().toString());
    configTime(READER_TZ, "pool.ntp.org", "time.google.com"); // clock / date on the idle screen
    showMsg("Wi-Fi OK!", 800, C_OK);
    if (!pingServer()) {
      showMsg("Server unreachable", 2500, C_BAD);
      Serial.println("[WARN] Server ping failed - check URL/port");
    } else {
      showMsg("Server OK!", 800, C_OK);
      registerDevice();
    }
  }

  // RC522
  SPI.begin();
  mfrc522.PCD_Init();
  delay(100);

  byte ver = mfrc522.PCD_ReadRegister(mfrc522.VersionReg);
  Serial.printf("[RC522] version reg: 0x%02X\n", ver);
  if (ver == 0x92 || ver == 0x91) {
    showMsg("RC522 OK", 600, C_OK);
  } else if (ver == 0x00 || ver == 0xFF) {
    showMsg("RC522 NOT FOUND!", 3000, C_BAD);
    Serial.println("[ERROR] RC522 not responding - check wiring (SDA->D8, MISO->D6)");
  } else {
    showMsg("RC522 unusual version", 1500, C_WARN);
  }

  showReadyScreen();

  // OTA: checks the server every 10 min for firmware deployed from the dashboard
  FlapOta::begin(FLAPMAIN_SERVER, FLAPMAIN_DEVICE_ID, FLAPMAIN_DEVICE_KEY);
}

// ===================== PHONE AS FLAP CARD =====================
// Phones (Flap app -> Settings -> Phone as Flap card) have a new random UID on every tap, so
// the UID can't identify them. Instead this reader selects the private Flap app on the phone
// (AID F0464C415001), sends a random 16-byte challenge, and forwards the phone's signed
// answer { pid, challenge, ctr, mac } as "phone_auth". The Flap server checks the signature
// and that the counter only goes up, so a copied or recorded tap can't be used again.

static byte isoBlockNum = 0; // ISO 14443-4 block number, toggles 0/1

String toHex(const byte* b, byte n) {
  static const char* HX = "0123456789abcdef";
  String s; s.reserve(n * 2);
  for (byte i = 0; i < n; i++) { s += HX[b[i] >> 4]; s += HX[b[i] & 0x0F]; }
  return s;
}

// Hardware timeout for one frame: cards answer in ~5 ms, phones can take 100 ms or more
void setRcTimeout(uint16_t ticks) { // 1 tick = 25 us (prescaler set by PCD_Init)
  mfrc522.PCD_WriteRegister(MFRC522::TReloadRegH, ticks >> 8);
  mfrc522.PCD_WriteRegister(MFRC522::TReloadRegL, ticks & 0xFF);
}

// One raw frame: append CRC_A, send, wait up to waitMs, check and strip the reply's CRC.
// (MFRC522::PCD_TransceiveData gives up after 36 ms, too soon for some phones.)
MFRC522::StatusCode rcFrame(const byte* data, byte len, byte* back, byte* backLen, uint16_t waitMs) {
  byte tx[64];
  if (len + 2 > sizeof(tx)) return MFRC522::STATUS_NO_ROOM;
  memcpy(tx, data, len);
  if (mfrc522.PCD_CalculateCRC(tx, len, tx + len) != MFRC522::STATUS_OK) return MFRC522::STATUS_CRC_WRONG;

  mfrc522.PCD_WriteRegister(MFRC522::CommandReg, MFRC522::PCD_Idle);
  mfrc522.PCD_WriteRegister(MFRC522::ComIrqReg, 0x7F);      // clear interrupt flags
  mfrc522.PCD_WriteRegister(MFRC522::FIFOLevelReg, 0x80);   // flush FIFO
  mfrc522.PCD_WriteRegister(MFRC522::FIFODataReg, len + 2, tx);
  mfrc522.PCD_WriteRegister(MFRC522::BitFramingReg, 0x00);
  mfrc522.PCD_WriteRegister(MFRC522::CommandReg, MFRC522::PCD_Transceive);
  mfrc522.PCD_SetRegisterBitMask(MFRC522::BitFramingReg, 0x80); // StartSend

  const uint32_t start = millis();
  bool received = false;
  while (millis() - start < waitMs) {
    byte irq = mfrc522.PCD_ReadRegister(MFRC522::ComIrqReg);
    if (irq & 0x30) { received = true; break; } // RxIRq | IdleIRq
    if (irq & 0x01) return MFRC522::STATUS_TIMEOUT; // TimerIRq
    yield();
  }
  if (!received) return MFRC522::STATUS_TIMEOUT;

  byte err = mfrc522.PCD_ReadRegister(MFRC522::ErrorReg);
  if (err & 0x13) return MFRC522::STATUS_ERROR; // BufferOvfl | ParityErr | ProtocolErr
  byte n = mfrc522.PCD_ReadRegister(MFRC522::FIFOLevelReg);
  if (n < 3 || n > *backLen) return MFRC522::STATUS_NO_ROOM;
  mfrc522.PCD_ReadRegister(MFRC522::FIFODataReg, n, back, 0);
  byte crc[2];
  if (mfrc522.PCD_CalculateCRC(back, n - 2, crc) != MFRC522::STATUS_OK) return MFRC522::STATUS_CRC_WRONG;
  if (back[n - 2] != crc[0] || back[n - 1] != crc[1]) return MFRC522::STATUS_CRC_WRONG;
  *backLen = n - 2;
  return MFRC522::STATUS_OK;
}

// Send one APDU in an ISO 14443-4 I-block; answers the phone's "wait" (S(WTX)) requests.
// Returns the response APDU (data + SW1 SW2) without the protocol byte.
bool isoApdu(const byte* apdu, byte len, byte* resp, byte* respLen) {
  byte frame[60];
  if (len + 1 > sizeof(frame)) return false;
  frame[0] = 0x02 | isoBlockNum;
  memcpy(frame + 1, apdu, len);
  byte back[64]; byte backLen = sizeof(back);
  if (rcFrame(frame, len + 1, back, &backLen, 300) != MFRC522::STATUS_OK) return false;

  for (byte waits = 0; waits < 20; waits++) {
    byte pcb = back[0];
    if ((pcb & 0xF7) == 0xF2 && backLen >= 2) { // S(WTX): phone needs more time, say yes
      byte wtx[2] = { 0xF2, (byte)(back[1] & 0x3F) };
      backLen = sizeof(back);
      if (rcFrame(wtx, 2, back, &backLen, 1000) != MFRC522::STATUS_OK) return false;
      continue;
    }
    if ((pcb & 0xE2) == 0x02 && !(pcb & 0x10)) { // I-block, not chained
      isoBlockNum ^= 1;
      if (backLen - 1 > *respLen) return false;
      *respLen = backLen - 1;
      memcpy(resp, back + 1, *respLen);
      return true;
    }
    return false; // R-block / chaining: not used by Flap phones
  }
  return false;
}

// Ask a tapped ISO-DEP device (phone) to prove it is a Flap phone card.
PhoneResult readFlapPhone(PhoneTap& out) {
  setRcTimeout(0xFFFF); // ~1.6 s hardware limit while talking to a phone; rcFrame's waitMs is the real limit
  isoBlockNum = 0;
  PhoneResult result = PHONE_COMM_ERROR;

  // RATS: FSD 64 bytes, CID 0. Reply is the ATS.
  byte rats[2] = { 0xE0, 0x50 };
  byte ats[64]; byte atsLen = sizeof(ats);
  if (rcFrame(rats, 2, ats, &atsLen, 300) == MFRC522::STATUS_OK) {
    static const byte selectFlap[] = { 0x00, 0xA4, 0x04, 0x00, 0x06, 0xF0, 0x46, 0x4C, 0x41, 0x50, 0x01, 0x00 };
    byte r[40]; byte rLen = sizeof(r);
    if (isoApdu(selectFlap, sizeof(selectFlap), r, &rLen)) {
      if (rLen >= 2 + 8 && r[rLen - 2] == 0x90 && r[rLen - 1] == 0x00 && r[0] == 0x01) {
        out.pid = "";
        for (byte i = 1; i < rLen - 2; i++) out.pid += (char)r[i];

        byte apdu[5 + 16 + 1] = { 0x80, 0x10, 0x00, 0x00, 0x10 };
        for (byte i = 0; i < 16; i += 4) { uint32_t v = ESP.random(); memcpy(apdu + 5 + i, &v, 4); } // hardware RNG
        apdu[21] = 0x00;
        byte a[40]; byte aLen = sizeof(a);
        if (isoApdu(apdu, sizeof(apdu), a, &aLen) && aLen == 4 + 16 + 2 && a[20] == 0x90 && a[21] == 0x00) {
          out.challenge = toHex(apdu + 5, 16);
          out.ctr = ((uint32_t)a[0] << 24) | ((uint32_t)a[1] << 16) | ((uint32_t)a[2] << 8) | a[3];
          out.mac = toHex(a + 4, 16);
          result = PHONE_OK;
        }
      } else {
        result = PHONE_NOT_FLAP; // phone/card answered, but has no (switched-on) Flap card
      }
    }
    byte deselect[1] = { 0xC2 };
    byte d[8]; byte dLen = sizeof(d);
    rcFrame(deselect, 1, d, &dLen, 50);
  }
  setRcTimeout(0x03E8); // back to the library default (25 ms) for cards
  return result;
}

// Android phones use a random 4-byte UID starting with 0x08
bool looksLikePhone() { return mfrc522.uid.size == 4 && mfrc522.uid.uidByte[0] == 0x08; }

// ===================== LOOP =====================
void loop() {
  FlapOta::loop(); // OTA update check (does nothing until one is due)

  // Reconnect Wi-Fi if dropped; update the footer when the state changes
  static bool wasUp = true;
  bool up = WiFi.status() == WL_CONNECTED;
  if (up != wasUp) { wasUp = up; drawFooter(); }
  if (!up) {
    WiFi.reconnect();
    delay(500);
    return;
  }

  // Idle: check for a new business screen now and then, keep the clock up to date
  if (idleShown) {
    if (!screenPolled || millis() - lastScreenPoll >= READER_POLL_MS) {
      screenPolled = true;
      lastScreenPoll = millis();
      if (pollScreen()) showReadyScreen();
    }
    static int lastMinute = -2;
    if ((wClock || wDate)) {
      int minute = -1;
      if (timeSynced()) { time_t now = time(nullptr); struct tm t; localtime_r(&now, &t); minute = t.tm_min; }
      if (minute != lastMinute) { lastMinute = minute; drawFooter(); }
    }
  }

  // Wait for a new card tap
  if (!mfrc522.PICC_IsNewCardPresent() || !mfrc522.PICC_ReadCardSerial()) {
    delay(80);
    return;
  }

  // Build UID string "04A1B2C3"
  String uid = "";
  for (byte i = 0; i < mfrc522.uid.size; i++) {
    if (mfrc522.uid.uidByte[i] < 0x10) uid += "0";
    uid += String(mfrc522.uid.uidByte[i], HEX);
  }
  uid.toUpperCase();

  // Phones and other ISO 14443-4 devices (SAK bit 0x20): try the Flap phone card first
  PhoneTap phone;
  bool isPhone = false;
  if (mfrc522.uid.sak & 0x20) {
    startFlap("Checking phone...");
    PhoneResult pr = readFlapPhone(phone);
    if (pr == PHONE_OK) {
      isPhone = true;
      uid = "PHONE:" + phone.pid; // the phone's UID changes every tap; debounce on its Flap ID
      Serial.println("[TAP] Flap phone " + phone.pid + " ctr=" + String(phone.ctr));
    } else if (looksLikePhone()) {
      mfrc522.PICC_HaltA();
      stopFlap();
      uint16_t c;
      showResult(pr == PHONE_NOT_FLAP ? "unknown" : "error",
                 pr == PHONE_NOT_FLAP ? "Phone card is off" : "Hold phone still",
                 pr == PHONE_NOT_FLAP ? "Flap > Settings >" : "Keep it on the",
                 pr == PHONE_NOT_FLAP ? "Phone as Flap card" : "reader, try again", &c);
      holdWithBar(2500, c);
      showReadyScreen();
      return;
    }
    // Otherwise an ISO-DEP card without the Flap app: use its UID like any card
  }

  // Debounce: ignore same card within cooldown window
  unsigned long now = millis();
  if (uid == lastUid && (now - lastSendTime) < COOLDOWN_MS) {
    mfrc522.PICC_HaltA();
    mfrc522.PCD_StopCrypto1();
    if (flapRunning) { stopFlap(); showReadyScreen(); }
    delay(100);
    return;
  }
  lastUid = uid;
  lastSendTime = now;

  Serial.println("[TAP] UID: " + uid);

  startFlap(isPhone ? "Phone verified" : "Card read");

  // Build POST payload
#if ARDUINOJSON_VERSION_MAJOR >= 7
  JsonDocument doc;
#else
  StaticJsonDocument<640> doc;
#endif
  doc["flapid"]  = "";
  doc["uid"]     = uid;
  doc["tag_uid"] = uid; // flapcard compatibility
  doc["type"]    = "card";
  if (isPhone) {
    doc["tag_type"] = "PHONE";
#if ARDUINOJSON_VERSION_MAJOR >= 7
    JsonObject pa = doc["phone_auth"].to<JsonObject>();
#else
    JsonObject pa = doc.createNestedObject("phone_auth");
#endif
    pa["pid"]       = phone.pid;
    pa["challenge"] = phone.challenge;
    pa["ctr"]       = phone.ctr;
    pa["mac"]       = phone.mac;
  }
  doc["device_id"] = FLAPMAIN_DEVICE_ID;
  doc["api_key"]   = FLAPMAIN_DEVICE_KEY;

  String payload;
  serializeJson(doc, payload);
  Serial.println("[POST] " + String(TAP_URL));
  Serial.println("[PAYLOAD] " + payload);

  setFlapText("Checking with server...");
  unsigned long busyStart = millis();
  String body = httpPost(TAP_URL, payload);
  while (millis() - busyStart < 700) delay(10); // let the wing flap at least one beat
  stopFlap();

  mfrc522.PICC_HaltA();
  mfrc522.PCD_StopCrypto1();

  // Parse response
  String status = "error", line1 = "", line2 = "", line3 = "", photoId = "";

  if (body.length() == 0) {
    line1 = "No server response";
    line2 = uid.substring(0, 26);
    line3 = "Check server/Wi-Fi";
  } else {
#if ARDUINOJSON_VERSION_MAJOR >= 7
    JsonDocument filter;
#else
    StaticJsonDocument<128> filter;
#endif
    filter["status"] = true;
    filter["message"] = true;
    filter["display"] = true;
    filter["user"] = true;
    filter["photo_id"] = true;
#if ARDUINOJSON_VERSION_MAJOR >= 7
    JsonDocument resp;
#else
    DynamicJsonDocument resp(3072);
#endif
    DeserializationError err = deserializeJson(resp, body, DeserializationOption::Filter(filter));

    if (err) {
      line1 = "Bad JSON response";
      line2 = uid.substring(0, 26);
      line3 = String(err.c_str());
      Serial.println("[JSON ERROR] " + String(err.c_str()) + " | Body: " + body);
    } else {
      status = resp["status"] | "error";
      photoId = resp["photo_id"] | "";
      printCardUser(uid, resp["user"]);
      if (resp["display"]) {
        line1 = resp["display"]["line1"] | "";
        line2 = resp["display"]["line2"] | "";
        line3 = resp["display"]["line3"] | "";
      } else {
        line1 = resp["message"] | "Done";
        line2 = uid.substring(0, 26);
      }
    }
  }

  // Show result
  unsigned long displayMs = (status == "defect" || status == "defective" || status == "lost" || status == "denied") ? 6000 : 3500;
  uint16_t barColor;
  bool photoSlot = scrShowPhoto && photoId.length() > 0;
  showResult(status, line1, line2, line3, &barColor, photoSlot);
  unsigned long shownAt = millis();
  if (photoSlot && !drawPhoto(photoId, PHOTO_X, PHOTO_Y)) Serial.println("[PHOTO] Could not show the cardholder photo");
  unsigned long spent = millis() - shownAt;
  holdWithBar(spent + 1500 < displayMs ? displayMs - spent : 1500, barColor);

  showReadyScreen();
}
