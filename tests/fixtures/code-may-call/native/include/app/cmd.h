#ifndef CMD_H
#define CMD_H
typedef int (*handler_t)(int);
struct pos { int line; int column; };
struct cmd {
  const char *name;
  struct pos at;
  int flags[2];
  union { int code; void *data; };
  handler_t fn;
  int (*undo)(int), depth;
  int (*steps[2])(int);
};
typedef struct {
  const char *name;
  int (*fn)(int);
} plugin_t;
extern struct cmd cmds[];
#define PAIR "pair", 0
#define CMD(name, fn) {name, {0, 0}, {0, 0}, {0}, fn}
#endif
