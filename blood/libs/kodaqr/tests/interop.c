#include "kodaqr.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

int main(void) {
    assert(kodaqr_abi_version()==1);
    const unsigned char message[]="Grit \xe2\x80\x94 \xe2\x98\x80";
    unsigned char grid[31329], text[8192];
    for(uint32_t level=0;level<4;level++){
        memset(grid, 129, sizeof grid);
        uint32_t side=kodaqr_encode(message,sizeof message-1,level,grid,1);
        assert(side>=21 && side<=177 && grid[0]==129);
        assert(kodaqr_encode(message,sizeof message-1,level,grid,sizeof grid)==side);
        assert(!blood_last_trap_code());
        memset(text, 97, sizeof text);
        assert(kodaqr_decode(side,grid,side*side,text,1)==sizeof message-1 && text[0]==97);
        assert(kodaqr_decode(side,grid,side*side,text,sizeof text)==sizeof message-1);
        assert(!memcmp(message,text,sizeof message-1) && text[sizeof message-1]==97);
        assert(kodaqr_decode(side,grid,side*side-1,text,sizeof text)==UINT32_MAX && !blood_last_trap_code());
    }
    puts("Native caller-owned QR buffers passed at all four levels");
}
