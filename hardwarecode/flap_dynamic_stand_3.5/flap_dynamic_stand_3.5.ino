/*
 * FlapMain IoT — Dynamic Stand 3.5" (dashboard-controlled sign)
 * ESP32 + 3.5" TFT LCD Shield (8-bit parallel, 320x480: ILI9486 / ILI9488 / ST7796) via LovyanGFX
 *
 * The screen shows what is set on the dashboard's "Dynamic Stands" page: theme, title,
 * message, footer, optional QR code and logo, and clock/date widgets.
 * It polls the server every STAND_POLL_MS with the content version it is showing and
 * only downloads new content when that changes. The last content and business logo are
 * saved in flash, so the stand shows them straight after a reboot, even without Wi-Fi.
 * Firmware updates come from the Firmware page (OTA, board "flap_dynamic_stand_3.5").
 *
 * Setup: copy config.h.example to config.h and fill it in. In the dashboard, add the
 * stand on Hardware & Devices with device type "dynamic_stand", activate it, and use
 * its own key.
 * Libraries: LovyanGFX (v1.x), ArduinoJson
 * (QR codes: qrcodegen.c/.h in this folder, Project Nayuki, MIT licence)
 *
 * WIRING (ESP32 DevKit -> 3.5" TFT LCD Shield, 8-bit parallel; no User_Setup.h needed):
 *   Shield Power (J4):
 *     GND  -> GND
 *     5V   -> 5V / VIN  (feeds onboard 3.3V regulator & backlight)
 *     3V3  -> 3V3       (feeds LCD logic / SD rail)
 *   Shield Control (J3 -> left side of 30-pin ESP32 DevKit):
 *     LCD_RST -> GPIO 32
 *     LCD_CS  -> GPIO 33
 *     LCD_RS  -> GPIO 25
 *     LCD_WR  -> GPIO 26
 *     LCD_RD  -> GPIO 27
 *   Shield Data Bus (J1/J2 -> right side of 30-pin ESP32 DevKit):
 *     LCD_D0  -> GPIO 4
 *     LCD_D1  -> GPIO 16
 *     LCD_D2  -> GPIO 17
 *     LCD_D3  -> GPIO 18
 *     LCD_D4  -> GPIO 19
 *     LCD_D5  -> GPIO 21
 *     LCD_D6  -> GPIO 22
 *     LCD_D7  -> GPIO 23
 *   (SD_SS, SD_DI, SD_DO, SD_SCK are only for the microSD slot and can be left unconnected.)
 */

#include <WiFi.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <Preferences.h>
#include <LittleFS.h>
#include <ArduinoJson.h>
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
#define FLAP_FW_VERSION "1.1.0"
#endif
#define FLAP_OTA_BOARD "flap_dynamic_stand_3.5"
#include "flap_ota.h"
#include "lgfx_shield.h"

LGFX tft;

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

// Promo video / GIF (FMJ1 MJPEG) cached in LittleFS
struct __attribute__((packed)) FmjHeader {
  char magic[4]; // {'F', 'M', 'J', '1'}
  uint16_t w;
  uint16_t h;
  uint16_t fps;
  uint16_t frames;
};
static_assert(sizeof(FmjHeader) == 12, "FmjHeader size");

const char* MEDIA_PATH = "/media.fmj";
bool littleFsOk = false;
String bizMediaId = "";
File mediaFile;
bool mediaPlaying = false;
int mediaX = 0, mediaY = 0;
float mediaScale = 1.0f;
uint16_t mediaTotalFrames = 0, mediaCurFrame = 0;
uint32_t mediaFrameIntervalMs = 125;
unsigned long mediaNextFrameAt = 0;
uint8_t* mediaFrameBuf = nullptr;
size_t mediaFrameCap = 0;

// Clock / date widgets: drawn into one area of the current screen, redrawn every minute
struct WidgetArea { bool on; int x, y, w, lines; uint16_t bg, color; bool center; };
WidgetArea widgetArea = { false, 0, 0, 0, 1, 0, 0, true };
bool widgetClock = false, widgetDate = false;

// ===================== THEMES & FONTS =====================
// Types used in function signatures must come before the first function (Arduino prototypes).
struct Theme { uint16_t bg, text, muted, header, headerText; };
// Fonts tried for the message, biggest first. LovyanGFX uses top-left origin for all fonts.
struct FontChoice { const lgfx::IFont* font; uint8_t size; int lineH; };
const FontChoice MESSAGE_FONTS[] = {
  { &fonts::FreeSansBold24pt7b, 1, 46 },
  { &fonts::FreeSansBold18pt7b, 1, 36 },
  { &fonts::FreeSansBold12pt7b, 1, 26 },
  { &fonts::FreeSansBold9pt7b,  1, 20 },
  { &fonts::Font2,              1, 16 },
  { nullptr,                    1, 10 },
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

void setDisplayBrightness(int percent) {
#if TFT_BL >= 0
  percent = constrain(percent, 10, 100);
  tft.setBrightness((uint8_t)((percent * 255) / 100));
#else
  (void)percent;
#endif
}

// Built-in fonts are ASCII only: turn other characters (UTF-8) into '?'
String asciiOnly(const String& s) {
  String out; out.reserve(s.length());
  for (unsigned i = 0; i < s.length(); i++) {
    uint8_t c = s[i];
    if (c == '\n' || (c >= 32 && c < 127)) out += (char)c;
    else if (c >= 0xC0) out += '?'; // first byte of a multi-byte character
  }
  return out;
}

uint16_t blend565(uint16_t a, uint16_t b, int t /*0..15, 15 = b*/) {
  int r = ((a >> 11) * (15 - t) + (b >> 11) * t) / 15;
  int g = (((a >> 5) & 63) * (15 - t) + ((b >> 5) & 63) * t) / 15;
  int bl = ((a & 31) * (15 - t) + (b & 31) * t) / 15;
  return (r << 11) | (g << 5) | bl;
}

uint16_t blend565a(uint16_t bg, uint16_t fg, uint8_t a /*0..255*/) {
  int r = ((bg >> 11) * (255 - a) + (fg >> 11) * a) / 255;
  int g = (((bg >> 5) & 63) * (255 - a) + ((fg >> 5) & 63) * a) / 255;
  int b = ((bg & 31) * (255 - a) + (fg & 31) * a) / 255;
  return (r << 11) | (g << 5) | b;
}

// Flap logo scaled cleanly to target size on 3.5" display
void drawLogo(int x, int y, int targetSize, uint16_t bg) {
  if (targetSize < 4) return;
  tft.startWrite();
  for (int r = 0; r < targetSize; r++) {
    int sr = r * STAND_LOGO_H / targetSize;
    for (int c = 0; c < targetSize; c++) {
      int sc = c * STAND_LOGO_W / targetSize;
      int i = sr * STAND_LOGO_W + sc;
      uint8_t b = pgm_read_byte(&STAND_LOGO_A[i >> 1]);
      int a = (i & 1) ? (b & 0x0F) : (b >> 4);
      tft.writePixel(x + c, y + r, blend565(bg, pgm_read_word(&STAND_LOGO[i]), a));
    }
  }
  tft.endWrite();
}

// Size the logo is drawn at inside a box (scaled to fit boxW x boxH, keeps aspect ratio)
void brandLogoSize(int boxW, int boxH, int& w, int& h) {
  int lw = bizLogoId.length() ? bizLogoW : STAND_LOGO_W;
  int lh = bizLogoId.length() ? bizLogoH : STAND_LOGO_H;
  if (lw <= 0 || lh <= 0 || boxW <= 0 || boxH <= 0) { w = h = 0; return; }
  w = boxW;
  h = lh * boxW / lw;
  if (h > boxH) {
    h = boxH;
    w = lw * boxH / lh;
  }
}

// The business logo if uploaded, otherwise the Flap logo; scaled to fit boxW x boxH and centred.
int drawBrandLogo(int x, int y, int boxW, int boxH, uint16_t bg) {
  bool biz = bizLogoId.length() > 0;
  int lw = biz ? bizLogoW : STAND_LOGO_W;
  int lh = biz ? bizLogoH : STAND_LOGO_H;
  int w, h;
  brandLogoSize(boxW, boxH, w, h);
  if (w < 4 || h < 4) return 0;
  int ox = x + (boxW - w) / 2;
  int oy = y + (boxH - h) / 2;
  tft.startWrite();
  for (int r = 0; r < h; r++) {
    int sr = r * lh / h;
    for (int c = 0; c < w; c++) {
      int sc = c * lw / w;
      int i = sr * lw + sc;
      uint16_t px;
      if (biz) {
        px = bizLogoHasAlpha ? blend565a(bg, bizLogoPx[i], bizLogoA[i]) : bizLogoPx[i];
      } else {
        uint8_t b = pgm_read_byte(&STAND_LOGO_A[i >> 1]);
        px = blend565(bg, pgm_read_word(&STAND_LOGO[i]), (i & 1) ? (b & 0x0F) : (b >> 4));
      }
      tft.writePixel(ox + c, oy + r, px);
    }
  }
  tft.endWrite();
  return h;
}

// ---- Clock / date widgets ----
const char* DAYS[] = { "Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat" };
const char* MONTHS[] = { "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec" };
const int WIDGET_LINE_H = 18; // Font2 is 16 px tall

int widgetLinesFor(int w) {
  if (!widgetClock && !widgetDate) return 0;
  if (widgetClock && widgetDate && w < 146) return 2; // "10:45  Mon 12 Dec"
  return 1;
}

void setWidgetArea(int x, int y, int w, int lines, uint16_t bg, uint16_t color, bool center) {
  widgetArea = { lines > 0, x, y, w, lines, bg, color, center };
}

void drawWidgets() {
  if (!widgetArea.on) return;
  WidgetArea& a = widgetArea;
  tft.setFont(&fonts::Font2);
  tft.setTextSize(1);
  tft.fillRect(a.x, a.y, a.w, a.lines * WIDGET_LINE_H, a.bg);
  struct tm t;
  bool synced = getLocalTime(&t, 0);
  char clock[8] = "--:--", date[16] = "";
  if (synced) {
    snprintf(clock, sizeof(clock), "%02d:%02d", t.tm_hour, t.tm_min);
    if (a.w >= 96) snprintf(date, sizeof(date), "%s %d %s", DAYS[t.tm_wday], t.tm_mday, MONTHS[t.tm_mon]);
    else snprintf(date, sizeof(date), "%d %s", t.tm_mday, MONTHS[t.tm_mon]);
  }
  String lines[2];
  if (a.lines == 2) { lines[0] = clock; lines[1] = date; }
  else lines[0] = String(widgetClock ? clock : "") + (widgetClock && widgetDate && date[0] ? "  " : "") + (widgetDate ? date : "");
  tft.setTextColor(a.color);
  for (int i = 0; i < a.lines; i++) {
    int tw = tft.textWidth(lines[i]);
    tft.setCursor(a.center ? a.x + (a.w - tw) / 2 : a.x + a.w - tw, a.y + i * WIDGET_LINE_H + 1);
    tft.print(lines[i]);
  }
  tft.setFont(nullptr);
}

int textWidth(const String& s) {
  return tft.textWidth(s);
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
void drawMessage(const String& msg, int x, int y, int w, int h, uint16_t color, int startFontIdx = 0) {
  if (!msg.length()) return;
  const int MAX_LINES = 16;
  String lines[MAX_LINES];
  int count = 0;
  const int numFonts = sizeof(MESSAGE_FONTS) / sizeof(MESSAGE_FONTS[0]);
  for (int fi = startFontIdx; fi < numFonts; fi++) {
    const FontChoice& f = MESSAGE_FONTS[fi];
    useFont(f);
    int maxLines = min(MAX_LINES, h / f.lineH);
    if (maxLines < 1) continue;
    bool fits = wrapText(msg, w, maxLines, lines, count);
    if (!fits && fi < numFonts - 1) continue;
    int top = y + (h - count * f.lineH) / 2;
    tft.setTextColor(color);
    for (int i = 0; i < count; i++) {
      int lx = x + (w - textWidth(lines[i])) / 2;
      tft.setCursor(lx, top + i * f.lineH);
      tft.print(lines[i]);
    }
    break;
  }
  tft.setFont(nullptr);
  tft.setTextSize(1);
}

// ---- QR codes ----
static uint8_t qrBuf[qrcodegen_BUFFER_LEN_FOR_VERSION(10)];
static uint8_t qrTmp[qrcodegen_BUFFER_LEN_FOR_VERSION(10)];

int encodeQr(const String& text, int maxVersion) {
  if (!qrcodegen_encodeText(text.c_str(), qrTmp, qrBuf, qrcodegen_Ecc_LOW, 1, maxVersion, qrcodegen_Mask_AUTO, true)) return 0;
  return qrcodegen_getSize(qrBuf);
}

int drawEncodedQr(int x, int y, int size, int quiet) {
  int n = qrcodegen_getSize(qrBuf);
  int m = size / (n + 2 * quiet);
  if (m < 2) return 0;
  int total = (n + 2 * quiet) * m;
  int ox = x + (size - total) / 2, oy = y + (size - total) / 2;
  tft.fillRect(ox, oy, total, total, 0xFFFF);
  tft.startWrite();
  for (int r = 0; r < n; r++)
    for (int c = 0; c < n; c++)
      if (qrcodegen_getModule(qrBuf, c, r)) tft.fillRect(ox + (c + quiet) * m, oy + (r + quiet) * m, m, m, 0x0000);
  tft.endWrite();
  return total;
}

// Wrapped text using a chosen FontChoice; returns the y below the last line
int drawWrappedFontText(const String& text, int x, int y, int w, int maxLines, uint16_t color,
                        const FontChoice& f, bool center = true) {
  if (!text.length() || maxLines < 1) return y;
  const int MAX = 16;
  String lines[MAX];
  int count = 0;
  useFont(f);
  if (!wrapText(text, w, min(maxLines, MAX), lines, count)) count = min(maxLines, MAX);
  tft.setTextColor(color);
  for (int i = 0; i < count; i++) {
    int lx = center ? x + (w - textWidth(lines[i])) / 2 : x;
    tft.setCursor(lx, y + i * f.lineH);
    tft.print(lines[i]);
  }
  tft.setFont(nullptr);
  tft.setTextSize(1);
  return y + count * f.lineH;
}

// Title bar text: biggest bold font that fits width & height
void drawTitleText(const String& title, int x, int y, int w, int h, uint16_t color) {
  const FontChoice titleFonts[] = {
    { &fonts::FreeSansBold18pt7b, 1, 34 },
    { &fonts::FreeSansBold12pt7b, 1, 24 },
    { &fonts::FreeSansBold9pt7b,  1, 18 },
    { &fonts::Font2,              1, 16 },
  };
  for (const FontChoice& f : titleFonts) {
    useFont(f);
    if (textWidth(title) <= w && tft.fontHeight() <= h) {
      tft.setTextColor(color);
      tft.setCursor(x + (w - textWidth(title)) / 2, y + (h - tft.fontHeight()) / 2);
      tft.print(title);
      tft.setFont(nullptr);
      return;
    }
  }
  drawWrappedFontText(title, x, y + (h - 16) / 2, w, 1, color, MESSAGE_FONTS[4]);
}

uint16_t titleOnWhite(const Theme& t) {
  return (t.header == 0xFC60 || t.header == 0x05E0) ? 0x18E3 : t.header;
}

// ---- Layout "qr_side" (landscape 480x320): big QR on white at left, logo / title / message right ----
bool renderQrSide(const Theme& t, const String& title, const String& message, const String& footer,
                  const String& qrText, bool showLogo) {
  tft.setRotation(TFT_ROTATION);
  int n = encodeQr(qrText, 10);
  if (!n) return false;
  tft.fillScreen(0xFFFF);
  dotBg = 0xFFFF;
  // Leave at least a 156 px column on the right for logo/title/message
  int m = max(2, min((H() - 16) / n, (W() - 28 - 156) / n));
  int qrW = n * m;
  if (!drawEncodedQr(12, (H() - qrW) / 2, qrW, 0)) return false;

  int colX = 12 + qrW + 12, colW = W() - colX - 10;
  int y = 12;
  if (showLogo && colW >= 48) {
    int lw, lh;
    brandLogoSize(min(colW, 96), 72, lw, lh);
    if (drawBrandLogo(colX, y, colW, lh, 0xFFFF)) y += lh + 10;
  }
  tft.fillRect(colX, y, colW, 3, t.header); // theme accent line
  y += 10;

  if (title.length()) {
    y = drawWrappedFontText(title, colX, y, colW, 3, titleOnWhite(t), MESSAGE_FONTS[2]); // 12pt bold
    y += 8;
  }

  int wLines = widgetLinesFor(colW);
  int footerH = footer.length() ? 36 : 0;
  int bottomY = H() - 10 - wLines * WIDGET_LINE_H;
  int msgAvail = bottomY - footerH - y - 4;

  // Pick 9pt bold if it fits cleanly, otherwise Font2
  const FontChoice& msgF = (msgAvail >= 60) ? MESSAGE_FONTS[3] : MESSAGE_FONTS[4];
  int msgLines = max(0, msgAvail / msgF.lineH);
  drawWrappedFontText(message, colX, y, colW, msgLines, 0x18E3, msgF);

  if (footer.length()) {
    drawWrappedFontText(footer, colX, bottomY - footerH + 2, colW, 2, 0x6B4D, MESSAGE_FONTS[4]);
  }
  setWidgetArea(colX, bottomY, colW, wLines, 0xFFFF, titleOnWhite(t), true);
  drawWidgets();
  return true;
}

// ---- Layout "qr_portrait" (portrait 320x480): stand mounted upright like a payment standee ----
bool renderQrPortrait(const Theme& t, const String& title, const String& message, const String& footer,
                      const String& qrText) {
  tft.setRotation(TFT_ROTATION_PORTRAIT);
  int n = encodeQr(qrText, 10);
  if (!n) return false;
  const int need = (n + 2) * 2;
  int headerH = title.length() ? 52 : 0;
  int wLines = widgetLinesFor(W() - 16) ? 1 : 0;

  const FontChoice& msgF = MESSAGE_FONTS[3];    // 9pt bold for message
  const FontChoice& ftrF = MESSAGE_FONTS[4];    // Font2 for footer
  int msgLines = message.length() ? 3 : 0;
  int ftrLines = footer.length() ? 1 : 0;
  int textH = (msgLines ? msgLines * msgF.lineH + 6 : 0) + (wLines ? WIDGET_LINE_H + 4 : 0) + (ftrLines ? ftrF.lineH + 4 : 0) + 12;

  while (msgLines > 0 && headerH + need + textH > H()) {
    msgLines--;
    textH = (msgLines ? msgLines * msgF.lineH + 6 : 0) + (wLines ? WIDGET_LINE_H + 4 : 0) + (ftrLines ? ftrF.lineH + 4 : 0) + 12;
  }
  if (headerH + need + textH > H()) { ftrLines = 0; wLines = 0; textH = 0; }
  if (headerH + need > H()) headerH = 0;

  int qrTop = headerH, qrH = H() - headerH - textH;
  tft.fillScreen(t.bg);
  if (headerH) {
    tft.fillRect(0, 0, W(), headerH, t.header);
    drawTitleText(title, 10, 0, W() - 20, headerH, t.headerText);
  }
  dotBg = headerH ? t.header : 0xFFFF;
  tft.fillRect(0, qrTop, W(), qrH, 0xFFFF);
  int size = min(W() - 8, qrH - 8);
  if (!drawEncodedQr((W() - size) / 2, qrTop + (qrH - size) / 2, size, 1)) return false;

  if (textH > 0) {
    int y = qrTop + qrH + 8;
    if (msgLines > 0) {
      y = drawWrappedFontText(message, 10, y, W() - 20, msgLines, t.text, msgF);
      y += 4;
    }
    if (wLines > 0) {
      setWidgetArea(10, y, W() - 20, 1, t.bg, t.text, true);
      drawWidgets();
      y += WIDGET_LINE_H + 4;
    }
    if (ftrLines > 0) {
      drawWrappedFontText(footer, 10, y, W() - 20, ftrLines, t.muted, ftrF);
    }
  }
  return true;
}

// Small red dot in the top-right corner while the server can't be reached
void drawOfflineDot(bool offline, uint16_t bg) {
  tft.fillCircle(W() - 12, 10, 5, offline ? 0xF800 : bg);
}

void showQrError() {
  tft.setRotation(TFT_ROTATION);
  tft.fillScreen(0xFFFF);
  dotBg = 0xFFFF;
  drawWrappedFontText("QR text too long", 20, H() / 2 - 14, W() - 40, 2, 0xF800, MESSAGE_FONTS[2]);
}

// Forward declaration for renderContent()
void stopMediaPlayback();
bool startMediaPlayback(int boxX, int boxY, int boxW, int boxH);
void serviceMedia();

// ===================== RENDER THE CONTENT =====================
void renderContent() {
  stopMediaPlayback();
#if ARDUINOJSON_VERSION_MAJOR >= 7
  JsonDocument doc;
#else
  DynamicJsonDocument doc(2048);
#endif
  if (deserializeJson(doc, contentJson)) return;

  Theme t = themeFor(doc["theme"] | "brand");
  String layout = doc["layout"] | "standard";
  String title = asciiOnly(doc["title"] | "");
  String message = asciiOnly(doc["message"] | "");
  String footer = asciiOnly(doc["footer"] | "");
  String qrText = doc["qr"] | "";
  bool showLogo = doc["show_logo"] | true;
  setDisplayBrightness(doc["brightness"] | 100);
  offlineShown = false;
  widgetClock = widgetDate = false;
  for (JsonVariant w : doc["widgets"].as<JsonArray>()) {
    String name = w.as<String>();
    if (name == "clock") widgetClock = true;
    if (name == "date") widgetDate = true;
  }
  widgetArea.on = false;

  // Promo Video / GIF layouts (3.5" stand)
  if ((layout == "media_full" || layout == "media_qr") && bizMediaId.length() && littleFsOk && LittleFS.exists(MEDIA_PATH)) {
    if (layout == "media_full" || !qrText.length()) {
      tft.setRotation(TFT_ROTATION);
      tft.fillScreen(0x0000);
      dotBg = 0x0000;
      if (startMediaPlayback(0, 0, W(), H())) {
        serviceMedia();
        return;
      }
    } else {
      tft.setRotation(TFT_ROTATION);
      tft.fillScreen(t.bg);
      dotBg = title.length() ? t.header : t.bg;
      int top = 0, bottom = H();
      if (title.length()) {
        const int hdrH = 46;
        tft.fillRect(0, 0, W(), hdrH, t.header);
        drawTitleText(title, 12, 0, W() - 28, hdrH, t.headerText);
        top = hdrH;
      }
      bool widgets = widgetClock || widgetDate;
      if (footer.length() || widgets) {
        bottom = H() - 30;
        tft.fillRect(10, bottom, W() - 20, 2, t.muted);
        int ww = widgets ? ((widgetClock && widgetDate) ? 156 : (widgetDate ? 104 : 52)) : 0;
        if (footer.length()) {
          tft.setFont(&fonts::Font2);
          tft.setTextSize(1);
          tft.setTextColor(t.muted);
          int maxW = W() - 20 - (ww ? ww + 10 : 0);
          String s = footer;
          while (tft.textWidth(s) > maxW && s.length() > 1) s.remove(s.length() - 1);
          int fx = ww ? 10 : (W() - tft.textWidth(s)) / 2;
          tft.setCursor(fx, bottom + 7);
          tft.print(s);
          tft.setFont(nullptr);
        }
        if (widgets) {
          if (footer.length()) setWidgetArea(W() - 10 - ww, bottom + 6, ww, 1, t.bg, t.muted, false);
          else setWidgetArea(10, bottom + 6, W() - 20, 1, t.bg, t.muted, true);
          drawWidgets();
        }
      }
      int bodyY = top + 8, bodyH = bottom - bodyY - 8;
      int rx = 268, rw = W() - rx - 10;
      int msgH = message.length() ? 42 : 0;
      int qBox = min(rw, bodyH - msgH - 4);
      tft.fillRect(rx, bodyY, rw, qBox + msgH + 4, 0xFFFF);
      if (encodeQr(qrText, 10)) drawEncodedQr(rx + (rw - qBox) / 2, bodyY + 2, qBox, 2);
      if (message.length()) drawWrappedFontText(message, rx + 4, bodyY + qBox + 4, rw - 8, 2, 0x18E3, MESSAGE_FONTS[4]);
      if (startMediaPlayback(10, bodyY, 248, bodyH)) {
        serviceMedia();
        return;
      }
    }
  }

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
    const int hdrH = 52;
    tft.fillRect(0, 0, W(), hdrH, t.header);
    drawTitleText(title, 12, 0, W() - 28, hdrH, t.headerText);
    top = hdrH;
  }

  bool widgets = widgetClock || widgetDate;
  if (footer.length() || widgets) {
    bottom = H() - 34;
    tft.fillRect(14, bottom, W() - 28, 2, t.muted);
    int ww = widgets ? ((widgetClock && widgetDate) ? 156 : (widgetDate ? 104 : 52)) : 0;
    if (footer.length()) {
      tft.setFont(&fonts::Font2);
      tft.setTextSize(1);
      tft.setTextColor(t.muted);
      int maxW = W() - 28 - (ww ? ww + 12 : 0);
      String s = footer;
      while (tft.textWidth(s) > maxW && s.length() > 1) s.remove(s.length() - 1);
      int fx = ww ? 14 : (W() - tft.textWidth(s)) / 2;
      tft.setCursor(fx, bottom + 9);
      tft.print(s);
      tft.setFont(nullptr);
    }
    if (widgets) {
      if (footer.length()) setWidgetArea(W() - 14 - ww, bottom + 8, ww, 1, t.bg, t.muted, false);
      else setWidgetArea(14, bottom + 8, W() - 28, 1, t.bg, t.muted, true);
      drawWidgets();
    }
  }

  int bodyY = top + 10, bodyH = bottom - bodyY - 10;
  int textX = 14, textW = W() - 28;

  if (qrText.length()) {
    int size = min(bodyH, 210);
    int qx = W() - size - 12;
    int drawn = encodeQr(qrText, 5) ? drawEncodedQr(qx, bodyY + (bodyH - size) / 2, size, 2) : 0;
    if (drawn) {
      textW = qx - textX - 10;
    } else {
      if (!renderQrSide(t, title, message, footer, qrText, showLogo)) showQrError();
      return;
    }
  } else if (showLogo) {
    int lw, lh;
    brandLogoSize(112, min(bodyH, 112), lw, lh);
    drawBrandLogo(14, bodyY, lw, bodyH, t.bg);
    textX = 14 + lw + 14;
    textW = W() - textX - 14;
  }
  drawMessage(message, textX, bodyY, textW, bodyH, t.text);
}

// Plain information screen (no content yet / not registered)
void showInfo(const char* l1, const char* l2, const char* l3 = "") {
  tft.setRotation(TFT_ROTATION);
  tft.fillScreen(0x0841);
  drawLogo((W() - 96) / 2, 26, 96, 0x0841);
  const char* lines[3] = { l1, l2, l3 };
  for (int i = 0; i < 3; i++) {
    const FontChoice& f = (i == 0) ? MESSAGE_FONTS[2] : MESSAGE_FONTS[3]; // 12pt headline, 9pt details
    drawWrappedFontText(lines[i], 20, 146 + i * 34, W() - 40, 1, i == 0 ? 0xFFFF : 0x9CF3, f);
  }
}

// ===================== SERVER =====================
String apiUrl(const String& path) {
  String b = FLAPMAIN_SERVER;
  while (b.endsWith("/")) b.remove(b.length() - 1);
  return b + path;
}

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
  if (code == 404) { http.end(); clearLogo(); return true; }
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
  memcpy(bizLogoPx, buf, n * 2);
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

// ---- Promo video / GIF (FMJ1 MJPEG) download & LittleFS playback ----
void stopMediaPlayback() {
  mediaPlaying = false;
  if (mediaFile) mediaFile.close();
}

void clearMedia() {
  stopMediaPlayback();
  bizMediaId = "";
  prefs.remove("media_id");
  if (littleFsOk && LittleFS.exists(MEDIA_PATH)) LittleFS.remove(MEDIA_PATH);
}

bool fetchMedia(const String& wantId) {
  if (!littleFsOk) { Serial.println("[STAND] LittleFS unavailable; skipping media download"); return false; }
  stopMediaPlayback();
  WiFiClientSecure secure;
  WiFiClient plain;
  HTTPClient http;
  String url = apiUrl("/v1/stands/media?device_id=" + String(FLAPMAIN_DEVICE_ID));
  bool ok = url.startsWith("https") ? (secure.setInsecure(), http.begin(secure, url)) : http.begin(plain, url);
  if (!ok) return false;
  const char* keys[] = { "X-Media-Id", "X-Media-Type" };
  http.collectHeaders(keys, 2);
  http.addHeader("X-Device-Key", FLAPMAIN_DEVICE_KEY);
  http.setTimeout(15000);
  int code = http.GET();
  if (code == 404) { http.end(); clearMedia(); return true; }
  if (code != 200) { Serial.printf("[STAND] Media download failed: HTTP %d\n", code); http.end(); return false; }

  int want = http.getSize();
  String id = http.header("X-Media-Id");
  File tmp = LittleFS.open("/media.tmp", "w");
  if (!tmp) { Serial.println("[STAND] Could not open /media.tmp"); http.end(); return false; }

  static uint8_t ioBuf[2048];
  WiFiClient* stream = http.getStreamPtr();
  int got = 0;
  unsigned long lastData = millis();
  while ((want <= 0 || got < want) && (http.connected() || stream->available() > 0)) {
    int a = stream->available();
    if (a > 0) {
      int n = stream->readBytes(ioBuf, min((size_t)a, sizeof(ioBuf)));
      if (n > 0) {
        if ((int)tmp.write(ioBuf, n) != n) {
          Serial.println("[STAND] LittleFS write error (partition full?)");
          tmp.close(); LittleFS.remove("/media.tmp"); http.end();
          return false;
        }
        got += n;
        lastData = millis();
      }
    } else {
      if (millis() - lastData > 8000) break;
      delay(1);
    }
  }
  tmp.close();
  http.end();

  if (got <= (int)sizeof(FmjHeader) || (want > 0 && got != want)) {
    Serial.printf("[STAND] Media download incomplete (%d/%d)\n", got, want);
    LittleFS.remove("/media.tmp");
    return false;
  }

  File chk = LittleFS.open("/media.tmp", "r");
  FmjHeader hdr;
  bool hdrOk = chk && chk.read((uint8_t*)&hdr, sizeof(hdr)) == sizeof(hdr) &&
               memcmp(hdr.magic, "FMJ1", 4) == 0 && hdr.w >= 16 && hdr.h >= 16 && hdr.frames >= 1;
  if (chk) chk.close();
  if (!hdrOk) {
    Serial.println("[STAND] Downloaded media has invalid FMJ1 header");
    LittleFS.remove("/media.tmp");
    return false;
  }

  LittleFS.remove(MEDIA_PATH);
  LittleFS.rename("/media.tmp", MEDIA_PATH);
  bizMediaId = id.length() ? id : wantId;
  prefs.putString("media_id", bizMediaId);
  Serial.printf("[STAND] Media %s (%ux%u @ %u fps, %u frames, %d bytes) saved\n",
                bizMediaId.c_str(), hdr.w, hdr.h, hdr.fps, hdr.frames, got);
  return true;
}

bool startMediaPlayback(int boxX, int boxY, int boxW, int boxH) {
  stopMediaPlayback();
  if (!littleFsOk || !LittleFS.exists(MEDIA_PATH)) return false;
  mediaFile = LittleFS.open(MEDIA_PATH, "r");
  if (!mediaFile) return false;
  FmjHeader hdr;
  if (mediaFile.read((uint8_t*)&hdr, sizeof(hdr)) != sizeof(hdr) ||
      memcmp(hdr.magic, "FMJ1", 4) != 0 || hdr.w == 0 || hdr.h == 0 || hdr.frames == 0) {
    mediaFile.close();
    return false;
  }
  if (!mediaFrameBuf) {
    mediaFrameCap = 32768;
    mediaFrameBuf = (uint8_t*)malloc(mediaFrameCap);
    if (!mediaFrameBuf) { mediaFile.close(); return false; }
  }
  float s = min((float)boxW / (float)hdr.w, (float)boxH / (float)hdr.h);
  mediaScale = s;
  mediaX = boxX + (boxW - (int)roundf(hdr.w * s)) / 2;
  mediaY = boxY + (boxH - (int)roundf(hdr.h * s)) / 2;
  uint16_t fps = constrain((int)hdr.fps, 1, 20);
  mediaFrameIntervalMs = 1000UL / fps;
  mediaTotalFrames = hdr.frames;
  mediaCurFrame = 0;
  mediaNextFrameAt = 0;
  mediaPlaying = true;
  return true;
}

void serviceMedia() {
  if (!mediaPlaying || !mediaFile) return;
  unsigned long now = millis();
  if ((long)(now - mediaNextFrameAt) < 0) return;
  mediaNextFrameAt = now + mediaFrameIntervalMs;

  if (mediaCurFrame >= mediaTotalFrames) {
    mediaFile.seek(sizeof(FmjHeader));
    mediaCurFrame = 0;
  }
  uint32_t frameLen = 0;
  if (mediaFile.read((uint8_t*)&frameLen, 4) != 4 || frameLen < 4 || frameLen > 49152) {
    mediaFile.seek(sizeof(FmjHeader));
    mediaCurFrame = 0;
    return;
  }
  if (frameLen > mediaFrameCap) {
    uint8_t* grown = (uint8_t*)realloc(mediaFrameBuf, frameLen);
    if (!grown) { stopMediaPlayback(); return; }
    mediaFrameBuf = grown;
    mediaFrameCap = frameLen;
  }
  if (mediaFile.read(mediaFrameBuf, frameLen) != frameLen) {
    mediaFile.seek(sizeof(FmjHeader));
    mediaCurFrame = 0;
    return;
  }
  if (fabsf(mediaScale - 1.0f) < 0.01f) {
    tft.drawJpg(mediaFrameBuf, frameLen, mediaX, mediaY);
  } else {
    tft.drawJpg(mediaFrameBuf, frameLen, mediaX, mediaY, 0, 0, 0, 0, mediaScale, mediaScale);
  }
  if (offlineShown) drawOfflineDot(true, dotBg);
  mediaCurFrame++;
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
    if (offlineShown) renderContent();
    return;
  }

  String logoId = doc["content"]["logo_id"] | "";
  static int logoFails = 0;
  if (logoId != bizLogoId) {
    if (!logoId.length()) clearLogo();
    else if (!fetchLogo(logoId) && ++logoFails < 3) return;
  }
  logoFails = 0;

  String mediaId = doc["content"]["media_id"] | "";
  static int mediaFails = 0;
  if (mediaId != bizMediaId) {
    if (!mediaId.length()) clearMedia();
    else if (!fetchMedia(mediaId) && ++mediaFails < 3) return;
  }
  mediaFails = 0;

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
  Serial.printf("\n=== FlapMain Dynamic Stand 3.5\" v%s (%s) ===\n", FLAP_FW_VERSION, FLAPMAIN_DEVICE_ID);

  tft.initAutoPanel();
  tft.setRotation(TFT_ROTATION);
  tft.setTextDatum(lgfx::top_left);
  tft.setTextWrap(false);
  setDisplayBrightness(100);

  // Last content from flash: shown immediately, even without Wi-Fi
  littleFsOk = LittleFS.begin(true);
  prefs.begin("stand", false);
  loadCachedLogo();
  bizMediaId = prefs.getString("media_id", "");
  if (!littleFsOk || (bizMediaId.length() && !LittleFS.exists(MEDIA_PATH))) bizMediaId = "";
  contentJson = prefs.getString("content", "");
  shownVersion = contentJson.length() ? prefs.getLong("version", 0) : 0;
  if (shownVersion > 0) {
    Serial.printf("[STAND] Showing saved content v%ld\n", shownVersion);
    renderContent();
  } else {
    showInfo("Flap Dynamic Stand 3.5\"", "Connecting to Wi-Fi...", WIFI_SSID);
  }

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  FlapOta::begin(FLAPMAIN_SERVER, FLAPMAIN_DEVICE_ID, FLAPMAIN_DEVICE_KEY);
}

void loop() {
  serviceMedia();

  if (WiFi.status() == WL_CONNECTED) {
    static bool announced = false;
    if (!announced) {
      announced = true;
      Serial.printf("[Wi-Fi] Connected, IP %s\n", WiFi.localIP().toString().c_str());
      configTzTime(STAND_TZ, "pool.ntp.org", "time.google.com");
    }
    if (millis() - lastPoll >= STAND_POLL_MS || lastPoll == 0) {
      lastPoll = millis();
      pollServer();
    }
    FlapOta::loop();
  }

  // Clock / date widgets: redraw when the minute changes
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
  delay(mediaPlaying ? 2 : 20);
}
