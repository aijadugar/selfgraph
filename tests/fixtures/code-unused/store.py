def load(id):
    return _row(id)


def _row(id):
    return id


class Store:
    def save(self):
        return 1

    def _drop(self):
        return 2


class Cache:
    def save(self):
        return 3

    def flush(self):
        return self.save()
