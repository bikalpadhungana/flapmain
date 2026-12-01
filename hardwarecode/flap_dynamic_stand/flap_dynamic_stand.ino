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
 * Business logo (uploaded in the dashboard / Flap): downloaded when its id changes, kept in
 * flash, drawn instead of the Flap logo. Widgets "clock" / "date": Nepal time from NTP,
 * redrawn every minute without a new publish.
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
#ifndef STAND_TZ
#define STAND_TZ "<+0545>-5:45" // Nepal (UTC+5:45) for the clock / date widgets
#endif

#ifndef FLAP_FW_VERSION
#define FLAP_FW_VERSION "1.3.0"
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
const unsigned QR_INLINE_MAX = 100; // longer QR text -> qr_side layout

// Business logo (max 48x48, RGB565 + optional 8-bit alpha), cached in flash
const int BIZ_LOGO_MAX = 48;
uint16_t bizLogoPx[BIZ_LOGO_MAX * BIZ_LOGO_MAX];
uint8_t bizLogoA[BIZ_LOGO_MAX * BIZ_LOGO_MAX];
int bizLogoW = 0, bizLogoH = 0;
bool bizLogoHasAlpha = false;
String bizLogoId = "";

// Clock / date widgets: drawn into one area of the current screen, redrawn every minute
struct WidgetArea { bool on; int x, y, w, lines; uint16_t bg, color; bool center; };
WidgetArea widgetArea = { false, 0, 0, 0, 1, 0, 0, true };
bool widgetClock = false, widgetDate = false;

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

uint16_t blend565a(uint16_t bg, uint16_t fg, uint8_t a /*0..255*/) {
  int r = ((bg >> 11) * (255 - a) + (fg >> 11) * a) / 255;
  int g = (((bg >> 5) & 63) * (255 - a) + ((fg >> 5) & 63) * a) / 255;
  int b = ((bg & 31) * (255 - a) + (fg & 31) * a) / 255;
  return (r << 11) | (g << 5) | b;
}

// Size the logo is drawn at inside a box (never enlarged, keeps its shape)
void brandLogoSize(int boxW, int boxH, int& w, int& h) {
  int lw = bizLogoId.length() ? bizLogoW : STAND_LOGO_W, lh = bizLogoId.length() ? bizLogoH : STAND_LOGO_H;
  w = lw; h = lh;
  if (w > boxW) { h = h * boxW / w; w = boxW; }
  if (h > boxH) { w = w * boxH / h; h = boxH; }
}

// The business logo if one was uploaded, otherwise the Flap logo; scaled down (nearest pixel)
// to fit boxW x boxH and centred in it. Returns the drawn height.
int drawBrandLogo(int x, int y, int boxW, int boxH, uint16_t bg) {
  bool biz = bizLogoId.length() > 0;
  int lw = biz ? bizLogoW : STAND_LOGO_W, lh = biz ? bizLogoH : STAND_LOGO_H;
  int w, h;
  brandLogoSize(boxW, boxH, w, h);
  if (w < 4 || h < 4) return 0;
  int ox = x + (boxW - w) / 2, oy = y + (boxH - h) / 2;
  uint16_t row[BIZ_LOGO_MAX];
  tft.startWrite();
  tft.setAddrWindow(ox, oy, w, h);
  for (int r = 0; r < h; r++) {
    int sr = r * lh / h;
    for (int c = 0; c < w; c++) {
      int i = sr * lw + c * lw / w;
      if (biz) {
        row[c] = bizLogoHasAlpha ? blend565a(bg, bizLogoPx[i], bizLogoA[i]) : bizLogoPx[i];
      } else {
        uint8_t b = pgm_read_byte(&STAND_LOGO_A[i >> 1]);
        row[c] = blend565(bg, pgm_read_word(&STAND_LOGO[i]), (i & 1) ? (b & 0x0F) : (b >> 4));
      }
    }
    tft.writePixels(row, w);
  }
  tft.endWrite();
  return h;
}

// ---- Clock / date widgets ----
const char* DAYS[] = { "Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat" };
const char* MONTHS[] = { "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec" };

// Lines the widgets need in a column of width w (clock + date side by side when they fit)
int widgetLinesFor(int w) {
  if (!widgetClock && !widgetDate) return 0;
  if (widgetClock && widgetDate && w < 17 * 6) return 2; // "10:45  Mon 12 Dec"
  return 1;
}

void setWidgetArea(int x, int y, int w, int lines, uint16_t bg, uint16_t color, bool center) {
  widgetArea = { lines > 0, x, y, w, lines, bg, color, center };
}

void drawWidgets() {
  if (!widgetArea.on) return;
  WidgetArea& a = widgetArea;
  tft.setFont(nullptr);
  tft.setTextSize(1);
  tft.fillRect(a.x, a.y, a.w, a.lines * 10, a.bg);
  struct tm t;
  bool synced = getLocalTime(&t, 0);
  char clock[8] = "--:--", date[16] = "";
  if (synced) {
    snprintf(clock, sizeof(clock), "%02d:%02d", t.tm_hour, t.tm_min);
    if (a.w >= 10 * 6) snprintf(date, sizeof(date), "%s %d %s", DAYS[t.tm_wday], t.tm_mday, MONTHS[t.tm_mon]);
    else snprintf(date, sizeof(date), "%d %s", t.tm_mday, MONTHS[t.tm_mon]);
  }
  String lines[2];
  if (a.lines == 2) { lines[0] = clock; lines[1] = date; }
  else lines[0] = String(widgetClock ? clock : "") + (widgetClock && widgetDate && date[0] ? "  " : "") + (widgetDate ? date : "");
  tft.setTextColor(a.color);
  for (int i = 0; i < a.lines; i++) {
    int tw = lines[i].length() * 6;
    tft.setCursor(a.center ? a.x + (a.w - tw) / 2 : a.x + a.w - tw, a.y + i * 10 + 1);
    tft.print(lines[i]);
  }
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
  if (showLogo && colW >= 24) {
    int lw, lh;
    brandLogoSize(colW, 48, lw, lh);
    if (drawBrandLogo(colX, y, colW, lh, 0xFFFF)) y += lh + 6;
  }
  tft.fillRect(colX, y, colW, 2, t.header);    // theme accent line
  y += 6;
  y = drawSmallText(title, colX, y, colW, 3, titleOnWhite(t));
  if (title.length()) y += 4;
  int wLines = widgetLinesFor(colW);
  int footerLines = footer.length() ? 2 : 0;
  int bottomY = H() - 3 - wLines * 10;          // widgets on the last line(s) of the column
  int msgLines = (bottomY - footerLines * 10 - y) / 10;
  y = drawSmallText(message, colX, y, colW, msgLines, 0x18E3);
  drawSmallText(footer, colX, bottomY - footerLines * 10, colW, footerLines, 0x6B4D);
  setWidgetArea(colX, bottomY, colW, wLines, 0xFFFF, titleOnWhite(t), true);
  drawWidgets();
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
  int wLines = widgetLinesFor(W() - 4) ? 1 : 0;  // 128 px fits clock + date on one line
  int textLines = (message.length() ? 2 : 0) + wLines + (footer.length() ? 1 : 0);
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
    // what is dropped first when space is short: footer, then widgets, then message lines
    int left = textLines;
    int msgLines = min(left, message.length() ? 2 : 0); left -= msgLines;
    int wl = min(left, wLines); left -= wl;
    int footerLines = min(left, footer.length() ? 1 : 0);
    y = drawSmallText(message, 2, y, W() - 4, msgLines, t.text);
    if (wl) { setWidgetArea(2, y, W() - 4, 1, t.bg, t.text, true); drawWidgets(); y += 10; }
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
  widgetClock = widgetDate = false;
  for (JsonVariant w : doc["widgets"].as<JsonArray>()) {
    String name = w.as<String>();
    if (name == "clock") widgetClock = true;
    if (name == "date") widgetDate = true;
  }
  widgetArea.on = false;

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
  bool widgets = widgetClock || widgetDate;
  if (footer.length() || widgets) {
    // bottom strip: footer (left, or centred alone) and widgets (right, or centred alone)
    bottom = H() - 13;
    tft.drawFastHLine(6, bottom, W() - 12, t.muted);
    int ww = widgets ? ((widgetClock && widgetDate) ? 17 : (widgetDate ? 10 : 5)) * 6 : 0;
    if (footer.length()) {
      tft.setTextSize(1);
      tft.setTextColor(t.muted);
      int maxChars = (W() - 12 - (ww ? ww + 6 : 0)) / 6;
      String s = footer.substring(0, maxChars);
      tft.setCursor(ww ? 6 : (W() - (int)s.length() * 6) / 2, bottom + 3);
      tft.print(s);
    }
    if (widgets) {
      if (footer.length()) setWidgetArea(W() - 6 - ww, bottom + 2, ww, 1, t.bg, t.muted, false);
      else setWidgetArea(6, bottom + 2, W() - 12, 1, t.bg, t.muted, true);
      drawWidgets();
    }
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
    int lw, lh;
    brandLogoSize(48, bodyH, lw, lh);
    drawBrandLogo(6, bodyY, lw, bodyH, t.bg);
    textX = 6 + lw + 6;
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

// ---- Business logo download / flash cache ----
void loadCachedLogo() {
  bizLogoId = prefs.getString("logo_id", "");
  bizLogoW = prefs.getInt("logo_w", 0);
  bizLogoH = prefs.getInt("logo_h", 0);
  bizLogoHasAlpha = prefs.getBool("logo_a", false);
  size_t n = (size_t)bizLogoW * bizLogoH;
  if (!bizLogoId.length() || n == 0 || bizLogoW > BIZ_LOGO_MAX || bizLogoH > BIZ_LOGO_MAX ||
      prefs.getBytes("logo_px", bizLogoPx, n * 2) != n * 2 ||
      (bizLogoHasAlpha && prefs.getBytes("logo_al", bizLogoA, n) != n)) {
    bizLogoId = "";
  }
}

void clearLogo() {
  bizLogoId = "";
  prefs.remove("logo_id");
  prefs.remove("logo_px");
  prefs.remove("logo_al");
}

// Download the business logo; keeps the old one if anything goes wrong
bool fetchLogo(const String& wantId) {
  WiFiClientSecure secure;
  WiFiClient plain;
  HTTPClient http;
  String url = apiUrl("/v1/stands/logo?device_id=" + String(FLAPMAIN_DEVICE_ID));
  bool ok = url.startsWith("https") ? (secure.setInsecure(), http.begin(secure, url)) : http.begin(plain, url);
  if (!ok) return false;
  const char* keys[] = { "X-Logo-Id", "X-Logo-W", "X-Logo-H", "X-Logo-Alpha" };
  http.collectHeaders(keys, 4);
  http.addHeader("X-Device-Key", FLAPMAIN_DEVICE_KEY);
  http.setTimeout(8000);
  int code = http.GET();
  if (code == 404) { http.end(); clearLogo(); return true; } // removed meanwhile
  if (code != 200) { Serial.printf("[STAND] Logo download failed: HTTP %d\n", code); http.end(); return false; }
  int w = http.header("X-Logo-W").toInt(), h = http.header("X-Logo-H").toInt();
  bool alpha = http.header("X-Logo-Alpha") == "1";
  String id = http.header("X-Logo-Id");
  size_t n = (size_t)w * h, want = n * 2 + (alpha ? n : 0);
  if (w < 1 || h < 1 || w > BIZ_LOGO_MAX || h > BIZ_LOGO_MAX || http.getSize() != (int)want) {
    Serial.println("[STAND] Logo has an unexpected size");
    http.end();
    return false;
  }
  static uint8_t buf[BIZ_LOGO_MAX * BIZ_LOGO_MAX * 3];
  WiFiClient* stream = http.getStreamPtr();
  size_t got = 0;
  unsigned long start = millis();
  while (got < want && millis() - start < 8000) {
    int a = stream->available();
    if (a > 0) got += stream->readBytes(buf + got, min((size_t)a, want - got));
    else delay(2);
  }
  http.end();
  if (got != want) { Serial.println("[STAND] Logo download incomplete"); return false; }
  memcpy(bizLogoPx, buf, n * 2);      // RGB565 little-endian = ESP32 uint16 order
  if (alpha) memcpy(bizLogoA, buf + n * 2, n);
  bizLogoW = w; bizLogoH = h; bizLogoHasAlpha = alpha; bizLogoId = id.length() ? id : wantId;
  prefs.putString("logo_id", bizLogoId);
  prefs.putInt("logo_w", w);
  prefs.putInt("logo_h", h);
  prefs.putBool("logo_a", alpha);
  prefs.putBytes("logo_px", bizLogoPx, n * 2);
  if (alpha) prefs.putBytes("logo_al", bizLogoA, n); else prefs.remove("logo_al");
  Serial.printf("[STAND] Business logo %s (%dx%d) saved\n", bizLogoId.c_str(), w, h);
  return true;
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

  // Business logo: download only when its id changed ("" = back to the Flap logo)
  String logoId = doc["content"]["logo_id"] | "";
  static int logoFails = 0;
  if (logoId != bizLogoId) {
    if (!logoId.length()) clearLogo();
    else if (!fetchLogo(logoId) && ++logoFails < 3) return; // retry on the next polls
    // after 3 failures: show the new content anyway (old / Flap logo); the next publish retries
  }
  logoFails = 0;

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
  loadCachedLogo();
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
    if (!announced) {
      announced = true;
      Serial.printf("[Wi-Fi] Connected, IP %s\n", WiFi.localIP().toString().c_str());
      configTzTime(STAND_TZ, "pool.ntp.org", "time.google.com"); // clock / date widgets
    }
    if (millis() - lastPoll >= STAND_POLL_MS || lastPoll == 0) {
      lastPoll = millis();
      pollServer();
    }
    FlapOta::loop();
  }

  // Clock / date widgets: redraw when the minute changes (and once the time is synced)
  static unsigned long lastTick = 0;
  static int lastMinute = -1;
  if (widgetArea.on && millis() - lastTick >= 1000) {
    lastTick = millis();
    struct tm t;
    int minute = getLocalTime(&t, 0) ? t.tm_min : -1;
    if (minute != lastMinute) { lastMinute = minute; drawWidgets(); }
  }

  // Red dot when the server has not answered for 30 s (content stays on screen)
  bool offline = millis() - lastPollOk > 30000 && millis() > 30000;
  if (offline && !offlineShown && shownVersion > 0) {
    drawOfflineDot(true, dotBg);
    offlineShown = true;
  }
  delay(20);
}
