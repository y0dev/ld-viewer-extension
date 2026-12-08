const char table[3000] = {1};
int counter = 5;
char buf[1500];
__attribute__((section(".ram_codetext"))) void fast(void) { counter++; }
void _start(void) { buf[counter] = table[counter]; fast(); for(;;); }
