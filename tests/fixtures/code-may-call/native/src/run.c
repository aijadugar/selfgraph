#include <app/cmd.h>

struct cmd_other { int (*fn)(int); };
static int other(int a) { return a; }
static int swap(int a) { return a; }

int run(struct cmd *p) { return p->fn(1); }
int run_undo(int i) { return (*cmds[i].undo)(1); }
int run_step(struct cmd **p, int i) { return ((*p)->steps[i])(1); }
int run_cast(void *raw) { return ((struct cmd *)raw)->fn(1); }
int run_other(struct cmd_other *p) { return p->fn(1); }
int run_shadowed(struct cmd *p) {
  { struct cmd_other *p = 0; p->fn(1); }
  return 0;
}
int run_unknown(struct missing *p) { return p->fn(1); }

void set(struct cmd_other *o, int (*late)(int)) {
  o->fn = other;
  o->fn = late;
}
void replace(struct cmd *p) { p->undo = &swap; }
