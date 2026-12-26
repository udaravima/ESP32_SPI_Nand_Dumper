#ifndef BOARD_PINS_H
#define BOARD_PINS_H
#include "driver/spi_master.h"

#if defined(CONFIG_IDF_TARGET_ESP32S3)
  #if defined(BOARD_S3_SUPERMINI)
    // ESP32-S3 Super Mini (FH4R2) carrier board v2.1 (hardware/esp32-s3-supermini-carrier).
    // All signals sit directly on the 2x9 castellated edges (zero bottom-pad bodge wires).
    #define NAND_PIN_CLK  12   // FSPICLK (left edge pin 5)
    #define NAND_PIN_D0   11   // FSPID   (left edge pin 6, MOSI / SIO0)
    #define NAND_PIN_D1   13   // FSPIQ   (left edge pin 4, MISO / SIO1)
    #define NAND_PIN_D2    8   // IO2     (left edge pin 9, GPIO matrix, quad only)
    #define NAND_PIN_D3    9   // FSPIHD  (left edge pin 8, SIO3, quad only)
    #define NAND_PIN_CS   10   // FSPICS0 (left edge pin 7)
    #define NAND_SPI_HOST SPI2_HOST
    // Carrier v2.1 power/sense/LED/OLED/buzzer/button/UART control
    #define HAT_PIN_VCC_EN       5   // Active-HIGH via BSS138 -> AO3401A P-FET (right edge pin 7)
    #define HAT_VCC_EN_ACTIVE_HIGH 1
    #define HAT_PIN_RW_SENSE     6   // Physical RO/RW slide switch (LOW=RO, HIGH=RW, right edge pin 8)
    #define HAT_PIN_VTGT_ADC     4   // V_TGT via 10k/10k divider (right edge pin 6)
    #define HAT_PIN_VBAT_ADC     7   // VBAT via 100k/100k divider (right edge pin 9)
    #define HAT_PIN_OLED_SDA     1   // I2C1 SDA for optional SSD1306 OLED (right edge pin 3)
    #define HAT_PIN_OLED_SCL     2   // I2C1 SCL for optional SSD1306 OLED (right edge pin 4)
    #define HAT_PIN_BUZZER       3   // Passive piezo buzzer via BSS138 FET (right edge pin 5)
    #define HAT_PIN_BTN_ACT      0   // Onboard BOOT button reused at runtime (active-LOW)
    #define HAT_PIN_UART_TX     43   // Target UART console TX (right edge pin 1)
    #define HAT_PIN_UART_RX     44   // Target UART console RX (right edge pin 2)
    #define HAT_PIN_RGB_LED     48   // Onboard WS2812 RGB LED
  #else
    // ESP32-S3 FSPI (SPI2) IOMUX pins. GPIO9-14 are plain I/O — not flash/PSRAM
    // (those are GPIO26-37), not strapping (0/3/45/46), not USB (19/20) or
    // UART0 (43/44). Per ESP32-S3 datasheet Table 2-1.
    #define NAND_PIN_CLK  12   // FSPICLK
    #define NAND_PIN_D0   11   // FSPID  (MOSI / SIO0)
    #define NAND_PIN_D1   13   // FSPIQ  (MISO / SIO1)
    #define NAND_PIN_D2   14   // FSPIWP (SIO2, quad only)
    #define NAND_PIN_D3    9   // FSPIHD (SIO3, quad only)
    #define NAND_PIN_CS   10   // FSPICS0
    #define NAND_SPI_HOST SPI2_HOST
    // Optional ESP32-S3 Chip Hat carrier board v1.0 control pins (hardware/esp32-chip-hat)
    #define HAT_PIN_VCC_EN       15  // Active-LOW P-FET target power switch (TGT_VCC_EN#)
    #define HAT_VCC_EN_ACTIVE_HIGH 0
    #define HAT_PIN_RW_SENSE     16  // Physical RO/RW slide switch sense (LOW=RO, HIGH=RW)
  #endif
#else
  // ESP32-classic VSPI (SPI3) IOMUX pins.
  #define NAND_PIN_CLK  18
  #define NAND_PIN_D0   23
  #define NAND_PIN_D1   19
  #define NAND_PIN_D2   22
  #define NAND_PIN_D3   21
  #define NAND_PIN_CS    5
  #define NAND_SPI_HOST SPI3_HOST
  // Optional Chip Hat carrier board control pins
  #define HAT_PIN_VCC_EN       25
  #define HAT_VCC_EN_ACTIVE_HIGH 0
  #define HAT_PIN_RW_SENSE     26
#endif

#endif // BOARD_PINS_H
