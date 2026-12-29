#pragma once

#define LGFX_USE_V1
#include <LovyanGFX.hpp>

// ===================== PINS & DISPLAY (8-BIT PARALLEL SHIELD) =====================
#ifndef TFT_RST
#define TFT_RST   32
#endif
#ifndef TFT_CS
#define TFT_CS    33
#endif
#ifndef TFT_RS
#define TFT_RS    25
#endif
#ifndef TFT_WR
#define TFT_WR    26
#endif
#ifndef TFT_RD
#define TFT_RD    27
#endif

#ifndef TFT_D0
#define TFT_D0    4
#endif
#ifndef TFT_D1
#define TFT_D1    16
#endif
#ifndef TFT_D2
#define TFT_D2    17
#endif
#ifndef TFT_D3
#define TFT_D3    18
#endif
#ifndef TFT_D4
#define TFT_D4    19
#endif
#ifndef TFT_D5
#define TFT_D5    21
#endif
#ifndef TFT_D6
#define TFT_D6    22
#endif
#ifndef TFT_D7
#define TFT_D7    23
#endif

#ifndef TFT_BL
#define TFT_BL    -1    // Shield backlight is hardwired via R1 (no BL pin)
#endif
#ifndef TFT_BUS_FREQ
#define TFT_BUS_FREQ 16000000 // 16 MHz 8-bit parallel (~128 Mbps, reliable on jumper wires)
#endif
#ifndef TFT_ROTATION
#define TFT_ROTATION 1  // landscape 480x320; 3 = upside down
#endif
#ifndef TFT_ROTATION_PORTRAIT
#define TFT_ROTATION_PORTRAIT 0 // portrait 320x480; 2 = upside down
#endif
#ifndef TFT_INVERT
#define TFT_INVERT false
#endif
#ifndef TFT_RGB_ORDER
#define TFT_RGB_ORDER false
#endif

class LGFX : public lgfx::LGFX_Device {
  lgfx::Bus_Parallel8 _bus_instance;
#ifdef TFT_DRIVER
  lgfx::TFT_DRIVER _panel_custom;
#else
  lgfx::Panel_ILI9486 _panel_9486;
  lgfx::Panel_ILI9488 _panel_9488;
  lgfx::Panel_ST7796  _panel_7796;
#endif
#if TFT_BL >= 0
  lgfx::Light_PWM _light_instance;
#endif

  void configurePanel(lgfx::Panel_Device* p) {
    auto cfg = p->config();
    cfg.pin_cs = TFT_CS;
    cfg.pin_rst = TFT_RST;
    cfg.pin_busy = -1;
    cfg.panel_width = 320;
    cfg.panel_height = 480;
    cfg.offset_x = 0;
    cfg.offset_y = 0;
    cfg.offset_rotation = 0;
    cfg.dummy_read_pixel = 8;
    cfg.dummy_read_bits = 1;
    cfg.readable = (TFT_RD >= 0);
    cfg.invert = TFT_INVERT;
    cfg.rgb_order = TFT_RGB_ORDER;
    cfg.dlen_16bit = false;
    cfg.bus_shared = false;
    p->config(cfg);
    p->setBus(&_bus_instance);
#if TFT_BL >= 0
    p->setLight(&_light_instance);
#endif
    setPanel(p);
  }

  static bool hasChipId(uint32_t raw, uint16_t target) {
    uint8_t b[4] = {
      (uint8_t)(raw & 0xFF), (uint8_t)((raw >> 8) & 0xFF),
      (uint8_t)((raw >> 16) & 0xFF), (uint8_t)((raw >> 24) & 0xFF)
    };
    for (int i = 0; i < 3; i++) {
      if (((uint16_t)b[i] << 8 | b[i + 1]) == target) return true;
      if (((uint16_t)b[i + 1] << 8 | b[i]) == target) return true;
    }
    return false;
  }

public:
  LGFX(void) {
    {
      auto cfg = _bus_instance.config();
      cfg.freq_write = TFT_BUS_FREQ;
      cfg.pin_wr = TFT_WR;
      cfg.pin_rd = TFT_RD;
      cfg.pin_rs = TFT_RS;
      cfg.pin_d0 = TFT_D0;
      cfg.pin_d1 = TFT_D1;
      cfg.pin_d2 = TFT_D2;
      cfg.pin_d3 = TFT_D3;
      cfg.pin_d4 = TFT_D4;
      cfg.pin_d5 = TFT_D5;
      cfg.pin_d6 = TFT_D6;
      cfg.pin_d7 = TFT_D7;
      _bus_instance.config(cfg);
    }
#if TFT_BL >= 0
    {
      auto cfg = _light_instance.config();
      cfg.pin_bl = TFT_BL;
      cfg.invert = false;
      cfg.freq = 5000;
      cfg.pwm_channel = 0;
      _light_instance.config(cfg);
    }
#endif
#ifdef TFT_DRIVER
    configurePanel(&_panel_custom);
#else
    configurePanel(&_panel_9486);
#endif
  }

  void initAutoPanel() {
    init();
#if !defined(TFT_DRIVER)
    if (TFT_RD >= 0) {
      startWrite();
      writeCommand(0xD3);
      uint32_t id = readData32();
      endWrite();
      Serial.printf("[TFT] 8-bit parallel ID (0xD3): 0x%08lX\n", (unsigned long)id);
      if (hasChipId(id, 0x9488)) {
        Serial.println("[TFT] Detected ILI9488");
        configurePanel(&_panel_9488);
        init();
      } else if (hasChipId(id, 0x7796)) {
        Serial.println("[TFT] Detected ST7796");
        configurePanel(&_panel_7796);
        init();
      }
    }
#endif
  }
};
