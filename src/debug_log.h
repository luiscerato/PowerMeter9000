#pragma once

#include <esp_log.h>

#define debugE(...) ESP_LOGE("PowerMeter", __VA_ARGS__)
#define debugW(...) ESP_LOGW("PowerMeter", __VA_ARGS__)
#define debugI(...) ESP_LOGI("PowerMeter", __VA_ARGS__)
#define debugD(...) ESP_LOGD("PowerMeter", __VA_ARGS__)
#define debugV(...) ESP_LOGV("PowerMeter", __VA_ARGS__)
