#include "app/cmd.h"

static int add(int a) { return a; }
static int sub(int a) { return -a; }
static int undo_add(int a) { return a; }
static int first(int a) { return a; }
static int second(int a) { return a; }
static int late(int a) { return a; }
static int plug(int a) { return a; }
static int lost(int a) { return a; }

struct cmd cmds[] = {
  {"add", {1, 2}, {3, 4}, {5}, add, undo_add, 6, {first, &second}},
  {.name = "sub", .fn = (handler_t)sub, 0, 7},
  [4] = {"gap", {0}, {0}, {0}, late},
  CMD("macro", lost),
  {PAIR, {0, 0}, {0}, lost},
  {"flat", 1, 2, {3, 4}, {5}, lost},
};
static plugin_t plugins[] = {{"plug", plug}, {"none", 0}};

struct guarded {
  int id;
#ifdef EXTRA
  int extra;
#endif
  int (*fn)(int);
  int (*other)(int);
};
static struct guarded guard = {1, lost, .other = late};

int run_plugin(int i) { return plugins[i].fn(1); }
int run_guard(struct guarded *g) { return g->fn(1) + g->other(1); }
