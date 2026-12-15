#include <stdio.h>

int engine_step(int x) {
    return x * 2;
}

int main(void) {
    printf("%d\n", engine_step(21));
    return 0;
}
