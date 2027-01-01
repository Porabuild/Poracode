#pragma once

// A compositor may require interactive approval. Subscribe before requesting
// the session, keep servicing the main loop, and match both request and
// session paths. Closing or replacing a binding invalidates late replies.
#define PORTAL_NAME "org.freedesktop.portal.Desktop"
#define SHORTCUTS PORTAL_NAME,"/org/freedesktop/portal/desktop","org.freedesktop.portal.GlobalShortcuts"
static struct {
    uint32_t id,serial;
    int subscribed,creating,active,failed;
    char path[512],request[512],trigger[96];
} shortcut;

static void portal_close(void) {
    shortcut.id=0;
    shortcut.active=shortcut.failed=shortcut.creating=0;
    if (*shortcut.request) bus.call_method(session,PORTAL_NAME,shortcut.request,
        "org.freedesktop.portal.Request","Close",NULL,NULL,"");
    if (*shortcut.path) bus.call_method(session,PORTAL_NAME,shortcut.path,
        "org.freedesktop.portal.Session","Close",NULL,NULL,"");
    shortcut.request[0]=shortcut.path[0]=0;
}
static int portal_activated(Message *m,void *data,void *error) {
    (void)data;(void)error;
    const char *path,*id;
    if (shortcut.active && bus.message_read(m,"os",&path,&id)>0 &&
        !strcmp(path,shortcut.path) && !strcmp(id,"quick-composer"))
        hotkey_fired(shortcut.id);
    return 0;
}
static int save_request(Message *reply) {
    const char *request;
    if (!reply || bus.message_read(reply,"o",&request)<=0 || strlen(request)>=sizeof shortcut.request) return 0;
    strcpy(shortcut.request,request);
    return 1;
}
// The portal may include unrelated results and other bindings, in any
// order. Leave each container at its end before advancing its parent.
static int portal_result(Message *m) {
    int entry,found=0;
    if (bus.message_enter_container(m,'a',"{sv}")<=0) return 0;
    while ((entry=bus.message_enter_container(m,'e',"sv"))>0) {
        const char *key;
        if (bus.message_read(m,"s",&key)<=0) return 0;
        if (shortcut.creating && !strcmp(key,"session_handle")) {
            const char *handle;
            if (found || bus.message_read(m,"v","s",&handle)<=0 || handle[0]!='/') return 0;
            if (strlen(handle)>=sizeof shortcut.path) {
                bus.call_method(session,PORTAL_NAME,handle,"org.freedesktop.portal.Session","Close",NULL,NULL,"");
                return 0;
            }
            strcpy(shortcut.path,handle);
            found=1;
        } else if (!shortcut.creating && !strcmp(key,"shortcuts")) {
            if (bus.message_enter_container(m,'v',"a(sa{sv})")<=0 ||
                bus.message_enter_container(m,'a',"(sa{sv})")<=0) return 0;
            int tuple;
            while ((tuple=bus.message_enter_container(m,'r',"sa{sv}"))>0) {
                const char *id;
                if (bus.message_read(m,"s",&id)<=0 || bus.message_skip(m,"a{sv}")<=0 ||
                    bus.message_exit_container(m)<0) return 0;
                if (!strcmp(id,"quick-composer")) found=1;
            }
            if (tuple<0 || bus.message_exit_container(m)<0 || bus.message_exit_container(m)<0) return 0;
        } else if (bus.message_skip(m,"v")<=0) return 0;
        if (bus.message_exit_container(m)<0) return 0;
    }
    return entry==0 && bus.message_exit_container(m)>=0 && found;
}
static void portal_failed(void) {
    // Retain the requested id until the recorder releases it. The tray
    // must not advertise an accelerator the compositor did not grant.
    uint32_t id=shortcut.id;
    portal_close();
    shortcut.id=id;
    shortcut.failed=1;
}
static int portal_response(Message *m,void *data,void *error) {
    (void)data;(void)error;
    const char *path=bus.message_get_path(m);
    if (!shortcut.id || !path || strcmp(path,shortcut.request)) return 0;
    shortcut.request[0]=0;
    unsigned status=2;
    if (bus.message_read(m,"u",&status)<=0 || status || !portal_result(m)) {
        portal_failed();
        return 0;
    }
    if (!shortcut.creating) {
        shortcut.active=1;
        return 0;
    }
    shortcut.creating=0;
    Message *reply=NULL;
    int rc=bus.call_method(session,SHORTCUTS,"BindShortcuts",NULL,&reply,"oa(sa{sv})sa{sv}",
        shortcut.path,1,"quick-composer",2,"description","s","New Task",
        "preferred_trigger","s",shortcut.trigger,"",0);
    if (rc<0 || !save_request(reply)) portal_failed();
    bus.message_unref(reply);
    return 0;
}
static int portal_bind(uint32_t id,uint32_t code,uint32_t mods) {
    if (!session || shortcut.id || !bus.message_get_path) return 0;
    if (!shortcut.subscribed) {
        if (bus.match_signal(session,NULL,PORTAL_NAME,NULL,"org.freedesktop.portal.Request","Response",portal_response,NULL)<0 ||
            bus.match_signal(session,NULL,SHORTCUTS,"Activated",portal_activated,NULL)<0) return 0;
        shortcut.subscribed=1;
    }
    char key[24];
    if (code==32) strcpy(key,"space");
    else if ((code>='a' && code<='z') || (code>='0' && code<='9')) snprintf(key,sizeof key,"%c",code);
    else if (code>=0xffbe && code<=0xffd5) snprintf(key,sizeof key,"F%u",code-0xffbd);
    else return 0;
    snprintf(shortcut.trigger,sizeof shortcut.trigger,"%s%s%s%s%s",mods&1?"CTRL+":"",
        mods&2?"SHIFT+":"",mods&4?"ALT+":"",mods&8?"LOGO+":"",key);
    char token[64];
    snprintf(token,sizeof token,"poracode_%u_%u",getpid(),++shortcut.serial);
    Message *reply=NULL;
    int rc=bus.call_method(session,SHORTCUTS,"CreateSession",NULL,&reply,"a{sv}",
        1,"session_handle_token","s",token);
    int ok=rc>=0 && save_request(reply);
    bus.message_unref(reply);
    if (ok) {shortcut.id=id;shortcut.creating=1;}
    return ok;
}
static uint32_t change_hotkey(uint32_t id,uint32_t code,uint32_t mods,uint32_t add) {
    if (!standalone || !id) return 0;
    if (!add && shortcut.id==id) {portal_close();return 1;}
    if (has_display("DISPLAY") && !has_display("WAYLAND_DISPLAY")) return x_hotkey(id,code,mods,add);
    return add && portal_bind(id,code,mods);
}
