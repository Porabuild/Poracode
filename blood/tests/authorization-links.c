// Check the native handoff policy without ever invoking a URL handler.
#include <assert.h>
#include <stdio.h>
#include "../packages/shell_desktop/external.c"

static void check(const char *url, int expected) {
    assert(web_allowed((const uint8_t *)url, strlen(url), 0) == expected);
}

static void check_general(const char *url, int expected) {
    assert(web_allowed((const uint8_t *)url, strlen(url), 1) == expected);
}

static void check_mail(const char *url, int expected) {
    assert(mail_allowed((const uint8_t *)url, strlen(url)) == expected);
}

int main(void) {
    check_general("http://example.test:8080/a?query=test", 1);
    check_general("https://example.test/a@b", 1);
    check_general("http://user@example.test/", 0);
    check_general("https://user:pass@example.test", 0);
    check_general("http://example.test:\t80", 0);
    check_general("http://example.test/\x01", 0);
    check_general("https://example.test/%0d", 0);
    check_general("http://example.test:0/", 0);
    check_general("http://example.test:65536/", 0);
    check_general("http://example.test:bad/", 0);
    check_general("file:///example", 0);
    check_general("data:text/html,test", 0);
    check_general("javascript:void(0)", 0);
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
    assert(!web_allowed(NULL, 120, 0));
    assert(!web_allowed((const uint8_t *)"https://a", AUTH_LINK_MAX + 1, 0));
    puts("PASS native authorization URL policy");
    return 0;
}
