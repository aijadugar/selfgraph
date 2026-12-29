struct cmd { int (*fn)(int); };
static int hidden(int a) { return a; }
static struct cmd one = {hidden};
int run_private(void) { return one.fn(1); }
