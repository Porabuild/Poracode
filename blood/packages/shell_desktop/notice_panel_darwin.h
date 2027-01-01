#pragma once
#include <stddef.h>
#include <stdint.h>

uint32_t pc_panel_open(uint64_t host);
void pc_panel_close(uint64_t ident);
void pc_panel_shutdown(void);
uint32_t pc_panel_show(uint64_t ident,const uint8_t *title,size_t n,const uint8_t *body,size_t length);
