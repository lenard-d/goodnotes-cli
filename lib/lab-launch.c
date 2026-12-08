#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

int main(int argc, char *argv[]) {
    if (argc != 3) return 64;
    if (setenv("DYLD_INSERT_LIBRARIES", argv[1], 1) != 0) return 65;
    execv(argv[2], argv + 2);
    perror("execv");
    return 66;
}
