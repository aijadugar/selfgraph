package store

func (Own) Close() error { return nil }

func (Local) Close() error            { return nil }
func (Local) All(sizes ...int) []Item { return nil }
