#pragma once
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>

// One main window per process. Native callbacks enqueue opaque indices only.
// The pump owns all platform calls, including release before Window.close.
extern uint64_t blood_ui_post_event(uint64_t,uint64_t,uint64_t,int64_t,int64_t);
extern uint32_t pc_executable_path(uint8_t *,size_t);
static uint64_t window_host;
static int standalone, nightly;
static char resource_root[32768];
enum { ROW_ITEM, ROW_HEADER, ROW_SEPARATOR, ROW_MORE, ROW_CHILD };

static void select_row(uint32_t generation,uint32_t row) {
    if (window_host) blood_ui_post_event(window_host,0x5054,0,row,generation);
}
static int reopen(void) {
    return window_host && blood_ui_post_event(window_host,19,0,0,0);
}
#if defined(__linux__)
static void hotkey_fired(uint32_t id) {
    if (window_host) blood_ui_post_event(window_host,11,0,id,0);
}
#endif
static void theme_changed(void) {
    if (window_host) blood_ui_post_event(window_host,0x5043,0,0,0);
}

static void platform_start(void);
static void platform_stop(void);
uint32_t pc_tray_power(uint32_t mask);
void pc_tray_badge(uint32_t count,uint32_t alert);

void pc_tray_start(uint64_t host,uint32_t owned,uint32_t channel,const uint8_t *path,size_t length) {
    if (!host || window_host || !path || length>=sizeof resource_root || memchr(path,0,length)) return;
    memcpy(resource_root,path,length);
    resource_root[length]=0;
    window_host=host;
    standalone=owned!=0;
    nightly=channel!=0;
    platform_start();
}
void pc_tray_stop(void) {
    if (!window_host) return;
    window_host=0;
    if (standalone) {
        pc_tray_power(0);
        pc_tray_badge(0,0);
    }
    platform_stop();
}

#if !defined(__linux__)
uint32_t pc_tray_hotkey(uint32_t id,uint32_t code,uint32_t mods,uint32_t add) {
    (void)id;(void)code;(void)mods;(void)add;
    // These platforms use WindowHost's Carbon and Win32 registrations.
    return 0;
}
#endif

#if !defined(__APPLE__)
#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#endif
uint32_t pc_emoji_panel(void) {
#ifdef _WIN32
    if (!GetActiveWindow() || GetActiveWindow()!=GetForegroundWindow()) return 0;
    INPUT keys[4] = {0};
    for (int i=0;i<4;i++) {
        keys[i].type=INPUT_KEYBOARD;
        keys[i].ki.wVk=(i==0 || i==3)?VK_LWIN:VK_OEM_PERIOD;
        if (i>=2) keys[i].ki.dwFlags=KEYEVENTF_KEYUP;
    }
    return SendInput(4,keys,sizeof(INPUT))==4;
#else
    return 0;
#endif
}
uint32_t pc_window_chrome(uint64_t host) {
    (void)host;
    return 0;
}
#endif
