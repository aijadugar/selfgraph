package model

import "io"

type Item struct{}
type Items = []Item

type Closer interface{ Close() error }

type Keeper interface {
	Closer
	Keep(a, b Item) (n int, err error)
}

type Lister interface{ All(sizes ...int) Items }
type Sealed interface{ seal() }
type Locked Sealed
type Sizer interface{ Size() int }
type Stream interface {
	io.Reader
	Close() error
}
type Getter[T any] interface{ Close() T }
type Number interface{ ~int | ~string }
type Empty interface{}

type Base struct{}

func (Base) seal() {}

func Lock(l Locked) { l.seal() }
