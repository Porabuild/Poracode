// Check the native handoff policy without ever invoking a URL handler.
#include <assert.h>
#include <stdio.h>
#include "../packages/shell_desktop/external.c"

static void check(const char *url, int expected) {
    assert(authorization_allowed((const uint8_t *)url, strlen(url)) == expected);
}

static void check_mail(const char *url, int expected) {
    assert(mail_allowed((const uint8_t *)url, strlen(url)) == expected);
}

int main(void) {
    check_mail("mailto:user@example.com", 1);
    check_mail("mailto:user+tag@example.com?subject=Hi&body=Text", 1);
    check_mail("mailto:user@example.com?attach=file:///tmp/note", 0);
    check_mail("mailto:user@example.com?subject=Hi&cc=other@example.com", 0);
    check_mail("mailto:user@example.com?body=Hi%0aBcc:other@example.com", 0);
    check_mail("mailto:user@example.com?body=text#fragment", 0);
    check_mail("mailto:user@example.com?subject=Hi;attach=x", 0);
    check_mail("mailto:user.example.com", 0);
    check_mail("mailto:user@@example.com", 0);

    check("https://login.example.test/request?next=%2Fwelcome", 1);
    check("http://127.0.0.1:49150/start", 1);
    check("HTTP://LOCALHOST?state=test", 1);
    check("http://[::1]:65535/", 1);
    check("http://127.0.0.1.example.test", 0);
    check("http://127.0.0.1:123abc", 0);
    check("http://[::1]:65536/", 0);
    check("http://localhost:", 0);
    check("http://localhost:01@elsewhere.test", 0);
    check("http://localhost%2Eexample.com", 0);
    check("https://user:password@login.example.test/", 0);
    check("https://?token=test", 0);
    check("http://login.example.test", 0);
    check("file:///example", 0);
    check("data:text/html,test", 0);
    check("javascript:void(0)", 0);
    assert(!authorization_allowed(NULL, 120));
    assert(!authorization_allowed((const uint8_t *)"https://a", AUTH_LINK_MAX + 1));
    puts("PASS native authorization URL policy");
    return 0;
}
