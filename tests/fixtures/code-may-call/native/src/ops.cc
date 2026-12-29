namespace io {
struct Ops {
  int (*read)(int) = nullptr;
  int size() { return 1; }
  static int count;
  int (*write)(int);
};
struct Built {
  Built(int (*w)(int), int (*r)(int));
  int (*read)(int);
  int (*write)(int);
};
}

static int do_read(int a) { return a; }
static int do_write(int a) { return a; }
static int twice(int a) { return a; }
static int twice(double a) { return 1; }

static const io::Ops table{do_read, do_write};
static io::Built built{do_write, do_read};
static io::Ops loose{.read = twice};

struct Other {
  int (*read)(int);
};
static Other other{do_write};

class File {
 public:
  int read() { return ops->read(1); }
  int write();

 private:
  const io::Ops *ops;
};
int File::write() { return this->ops->write(1); }
int run_built(io::Built &b) { return b.read(1); }
struct Held {
  Other *held;
};
static io::Ops held{do_read, do_write};
struct Derived : Held {
  int run() { return held->read(1); }
};
static int given(int a) { return a; }
void keep(io::Ops *ops, int given(int)) { ops->write = given; }
int run_lambda(Other *ops) {
  auto go = [](const io::Ops *ops) -> int { return ops->read(1); };
  return go(&table);
}
int run_auto() { auto copy = table; return copy.read(1); }
