package store

import m "example.com/shop/model"

type Disk struct{}

func (d *Disk) Keep(first m.Item, second m.Item) (int, error) { return 0, nil }

type Cached struct{ *Disk }

type Hidden struct {
	*Disk
	Close bool
}

type Pair struct {
	Disk
	Other
}

type Sub struct{ m.Base }

type Own struct{}

func (Own) seal() {}

type Handle = *Disk

type Held struct{ Handle }

type Local struct{ Disk }

type Owned = *Own

func (Owned) Size() int { return 0 }
