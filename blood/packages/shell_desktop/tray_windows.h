#define COBJMACROS
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <commctrl.h>
#include <shobjidl.h>
#include <shellapi.h>
#include <wchar.h>

static HWND mainWindow;
static unsigned appearance,motion;
uint32_t pc_tray_initial(void);
static NOTIFYICONDATAW ni;
static UINT restartMsg,focusMsg;
static HMENU activeMenu,building,moreMenu;
static uint32_t generation,nextRow,activeGeneration,badgeCount;
static int added,com;
static ITaskbarList3 *bar;
enum { TRAY_MESSAGE=WM_APP+0x514 };

struct WindowSearch { DWORD pid; HWND found; };
static BOOL CALLBACK findWindow(HWND hwnd,LPARAM data) {
    struct WindowSearch *search=(struct WindowSearch *)data;
    DWORD pid=0;
    GetWindowThreadProcessId(hwnd,&pid);
    if (pid!=search->pid || GetWindow(hwnd,GW_OWNER)) return TRUE;
    WCHAR title[64];
    if (!GetWindowTextW(hwnd,title,64) || (wcscmp(title,L"Poracode") && wcscmp(title,L"Poracode Nightly"))) return TRUE;
    search->found=hwnd;
    return FALSE;
}
uint32_t pc_tray_focus(uint32_t pid) {
    struct WindowSearch search={pid,NULL};
    EnumWindows(findWindow,(LPARAM)&search);
    if (!search.found) return 0;
    AllowSetForegroundWindow(pid);
    UINT msg=RegisterWindowMessageW(L"Poracode.Blood.Focus");
    DWORD_PTR ack=0;
    return msg && SendMessageTimeoutW(search.found,msg,0,0,SMTO_ABORTIFHUNG,500,&ack) && ack==0x5043;
}

static int dark(const WCHAR *name) {
    DWORD value=1,size=sizeof value;
    RegGetValueW(HKEY_CURRENT_USER,L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
        name,RRF_RT_REG_DWORD,NULL,&value,&size);
    return !value;
}
// UPSTREAM(blood/reduced-motion-host): read the Windows client-area animation setting.
static unsigned reducedMotion(void) {
    BOOL animate=TRUE;
    return SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION,0,&animate,0) && !animate ? 16u : 0u;
}
static HICON shellIcon(void) {
    WCHAR path[32768];
    int n=MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,resource_root,-1,path,32768);
    if (n>0 && n<32600) {
        const WCHAR *tone=dark(L"SystemUsesLightTheme") ? L"" : L"-dark";
        const WCHAR *channel=nightly ? L"-nightly" : L"";
        for (int i=0;i<4;i++) {
            swprintf(path+n-1,32769-n,L"\\%lstray-icon%ls%ls.ico",i==1 ? L"..\\..\\build\\" : L"",
                i==3 ? L"" : channel,i>=2 ? L"" : tone);
            HICON h=LoadImageW(NULL,path,IMAGE_ICON,16,16,LR_LOADFROMFILE);
            if (h) return h;
        }
    }
    HICON icon=(HICON)SendMessageW(mainWindow,WM_GETICON,ICON_SMALL,0);
    return CopyIcon(icon ? icon : LoadIconW(NULL,MAKEINTRESOURCEW(32512)));
}
static void installIcon(void) {
    HICON old=ni.hIcon;
    ni.hIcon=shellIcon();
    added=ni.hIcon && Shell_NotifyIconW(added ? NIM_MODIFY : NIM_ADD,&ni);
    if (old) DestroyIcon(old);
}

static HICON overlay(uint32_t count) {
    HDC dc=CreateCompatibleDC(NULL);
    if (!dc) return NULL;
    BITMAPINFO info={0};
    info.bmiHeader.biSize=sizeof(BITMAPINFOHEADER);
    info.bmiHeader.biWidth=32; info.bmiHeader.biHeight=-32;
    info.bmiHeader.biPlanes=1; info.bmiHeader.biBitCount=32;
    DWORD *pixels=NULL;
    HBITMAP image=CreateDIBSection(dc,&info,DIB_RGB_COLORS,(void **)&pixels,NULL,0);
    static const BYTE bits[128]={0};
    HBITMAP mask=CreateBitmap(32,32,1,1,bits);
    HICON result=NULL;
    if (image && mask) {
        HGDIOBJ old=SelectObject(dc,image);
        RECT r={0,0,32,32};
        FillRect(dc,&r,GetStockObject(BLACK_BRUSH));
        HBRUSH red=CreateSolidBrush(RGB(210,35,53));
        if (red) {FillRect(dc,&r,red);DeleteObject(red);}
        SetBkMode(dc,TRANSPARENT);
        SetTextColor(dc,RGB(255,255,255));
        WCHAR text[8];
        if (count>99) wcscpy(text,L"99+");
        else swprintf(text,8,L"%u",count);
        DrawTextW(dc,text,-1,&r,DT_CENTER|DT_VCENTER|DT_SINGLELINE);
        GdiFlush();
        for (int i=0;i<1024;i++) pixels[i]|=0xff000000;
        SelectObject(dc,old);
        ICONINFO ii={TRUE,0,0,mask,image};
        result=CreateIconIndirect(&ii);
    }
    if (mask) DeleteObject(mask);
    if (image) DeleteObject(image);
    DeleteDC(dc);
    return result;
}
void pc_tray_badge(uint32_t count,uint32_t alert) {
    badgeCount=count;
    if (!mainWindow) return;
    if (alert && GetForegroundWindow()!=mainWindow) {
        FLASHWINFO flash={sizeof flash,mainWindow,FLASHW_TRAY,3,0};
        FlashWindowEx(&flash);
    }
    if (bar) {
        HICON icon=count ? overlay(count) : NULL;
        ITaskbarList3_SetOverlayIcon(bar,mainWindow,icon,L"Poracode unread");
        if (icon) DestroyIcon(icon);
    }
}
static LRESULT CALLBACK messages(HWND hwnd,UINT msg,WPARAM wp,LPARAM lp,UINT_PTR id,DWORD_PTR data) {
    (void)id;(void)data;
    if (msg==WM_SETTINGCHANGE || msg==WM_THEMECHANGED) {
        appearance=pc_tray_initial();
        motion=reducedMotion();
        if (standalone) installIcon();
        theme_changed();
    }
    if (standalone && restartMsg && msg==restartMsg) {added=0;installIcon();pc_tray_badge(badgeCount,0);theme_changed();}
    if (standalone && focusMsg && msg==focusMsg) {return reopen() ? 0x5043 : 0;}
    if (standalone && msg==TRAY_MESSAGE && wp==ni.uID) {
        if (lp==WM_LBUTTONUP || lp==WM_LBUTTONDBLCLK) reopen();
        if (lp==WM_RBUTTONUP && activeMenu) {
            POINT p;
            if (!GetCursorPos(&p)) return 0;
            SetForegroundWindow(hwnd);
            UINT item=TrackPopupMenuEx(activeMenu,TPM_RETURNCMD|TPM_RIGHTBUTTON,p.x,p.y,hwnd,NULL);
            PostMessageW(hwnd,WM_NULL,0,0);
            if (item) select_row(activeGeneration,item-1);
        }
        return 0;
    }
    return DefSubclassProc(hwnd,msg,wp,lp);
}

uint32_t pc_tray_initial(void) { return dark(L"AppsUseLightTheme") ? 2u : 1u; }
void pc_tray_restore(void) {
    if (mainWindow && IsIconic(mainWindow)) ShowWindow(mainWindow,SW_RESTORE);
}
static void platform_start(void) {
    appearance=pc_tray_initial();
    motion=reducedMotion();
    struct WindowSearch search={GetCurrentProcessId(),NULL};
    EnumWindows(findWindow,(LPARAM)&search);
    mainWindow=search.found;
    if (!mainWindow || !SetWindowSubclass(mainWindow,messages,1,0) || !standalone) return;
    focusMsg=RegisterWindowMessageW(L"Poracode.Blood.Focus");
    restartMsg=RegisterWindowMessageW(L"TaskbarCreated");
    ni.cbSize=sizeof ni;
    ni.hWnd=mainWindow; ni.uID=1; ni.uCallbackMessage=TRAY_MESSAGE;
    ni.uFlags=NIF_ICON|NIF_TIP|NIF_MESSAGE;
    wcscpy(ni.szTip,nightly ? L"Poracode Nightly" : L"Poracode");
    installIcon();
    com=SUCCEEDED(CoInitializeEx(NULL,COINIT_APARTMENTTHREADED));
    if (SUCCEEDED(CoCreateInstance(&CLSID_TaskbarList,NULL,CLSCTX_INPROC_SERVER,&IID_ITaskbarList3,(void **)&bar)) &&
        FAILED(ITaskbarList3_HrInit(bar))) {
        ITaskbarList3_Release(bar);
        bar=NULL;
    }
}
uint32_t pc_tray_poll(void) {
    return appearance | (added && activeMenu ? 4u : 0u) | motion;
}
void pc_tray_begin(uint32_t gen) {
    building=CreatePopupMenu(); moreMenu=NULL; generation=gen; nextRow=0;
}
void pc_tray_item(uint32_t kind,const uint8_t *label,size_t size) {
    UINT_PTR row=++nextRow;
    if (kind==ROW_SEPARATOR) {AppendMenuW(building,MF_SEPARATOR,0,NULL);return;}
    WCHAR text[1024],escaped[2049];
    int n=MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,(const char*)label,(int)size,text,1024);
    int j=0;
    for (int i=0;i<n;i++) {if(text[i]==L'&') escaped[j++]=L'&'; escaped[j++]=text[i];}
    escaped[j]=0;
    if (kind==ROW_MORE) {
        moreMenu=CreatePopupMenu();
        if (!AppendMenuW(building,MF_POPUP,(UINT_PTR)moreMenu,escaped)) {DestroyMenu(moreMenu);moreMenu=NULL;}
    } else AppendMenuW(kind==ROW_CHILD ? moreMenu : building,kind==ROW_HEADER ? MF_GRAYED : MF_STRING,row,escaped);
}
void pc_tray_commit(void) {
    if (activeMenu) DestroyMenu(activeMenu);
    activeMenu=building; activeGeneration=generation;building=NULL;
}
uint32_t pc_tray_power(uint32_t mask) {
    static uint32_t current;
    if (SetThreadExecutionState(ES_CONTINUOUS | (mask&1 ? ES_SYSTEM_REQUIRED : 0) |
            (mask&2 ? ES_DISPLAY_REQUIRED : 0))) current=mask;
    return current;
}
struct LoginBuffers { WCHAR exe[32768],cmd[32768],old[32768]; };
static uint32_t sync_login(uint32_t enabled,struct LoginBuffers *buffers) {
    const WCHAR *key=L"Software\\Microsoft\\Windows\\CurrentVersion\\Run";
    const WCHAR *name=nightly ? L"PoracodeBloodNightly" : L"PoracodeBlood";
    WCHAR *exe=buffers->exe,*cmd=buffers->cmd,*old=buffers->old;
    DWORD len=GetModuleFileNameW(NULL,exe,32768);
    if (!len || len>=32750) return 0;
    swprintf(cmd,32768,L"\"%ls\" --startup",exe);
    DWORD size=sizeof buffers->old;
    LSTATUS result=RegGetValueW(HKEY_CURRENT_USER,key,name,RRF_RT_REG_SZ,NULL,old,&size);
    if (!enabled) return result==ERROR_FILE_NOT_FOUND || (result==ERROR_SUCCESS &&
        RegDeleteKeyValueW(HKEY_CURRENT_USER,key,name)==ERROR_SUCCESS);
    if (result==ERROR_SUCCESS && !wcscmp(old,cmd)) return 1;
    return RegSetKeyValueW(HKEY_CURRENT_USER,key,name,REG_SZ,cmd,(DWORD)((wcslen(cmd)+1)*sizeof(WCHAR)))==ERROR_SUCCESS;
}
uint32_t pc_tray_login(uint32_t enabled) {
    struct LoginBuffers *buffers=calloc(1,sizeof *buffers);
    if (!buffers) return 0;
    uint32_t ok=sync_login(enabled,buffers);
    free(buffers);
    return ok;
}
static void platform_stop(void) {
    if (added) Shell_NotifyIconW(NIM_DELETE,&ni);
    if (mainWindow) RemoveWindowSubclass(mainWindow,messages,1);
    if (activeMenu) DestroyMenu(activeMenu);
    if (ni.hIcon) DestroyIcon(ni.hIcon);
    if (bar) ITaskbarList3_Release(bar);
    if (com) CoUninitialize();
    activeMenu=NULL;bar=NULL;mainWindow=NULL;added=com=0;ni=(NOTIFYICONDATAW){0};
}
