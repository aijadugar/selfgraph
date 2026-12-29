import logging

__all__ = ["install_fallback"]


class _Fallback(logging.Handler):
    def emit(self, record: logging.LogRecord) -> None:
        """Print a selfgraph record the way logging's last resort would, with a "selfgraph:" prefix, when no other
        handler would see it.

        @param record (logging.LogRecord): the record.
        @return (None): nothing.
        """
        logger: logging.Logger | None = logging.getLogger(record.name)
        while logger is not None:
            if any(handler is not self for handler in logger.handlers):
                return
            logger = logger.parent if logger.propagate else None
        last = logging.lastResort
        if last is not None and record.levelno >= last.level:
            last.handle(
                logging.makeLogRecord({**record.__dict__, "msg": f"selfgraph: {record.getMessage()}", "args": None})
            )


def install_fallback() -> None:
    """Give the selfgraph logger its prefixed last resort once, leaving every other logger as it is.

    @return (None): nothing.
    """
    logger = logging.getLogger("selfgraph")
    if not any(isinstance(handler, _Fallback) for handler in logger.handlers):
        logger.addHandler(_Fallback())
