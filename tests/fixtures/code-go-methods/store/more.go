package store

import "example.com/shop/model"

type Item struct{}

type Other struct{}

func (Other) Keep(a, b Item) (int, error) { return 0, nil }
func (Other) Close() error                { return nil }

type Box[T any] struct{ value T }

func (b Box[T]) Close() error          { return nil }
func (b Box[T]) All(sizes ...T) []Item { return nil }

func (d *Disk) Close() error                  { return nil }
func (d *Disk) Read(p []byte) (int, error)    { return 0, nil }
func (d *Disk) All(sizes ...int) []model.Item { return nil }
func (o Other) All(sizes []int) []model.Item  { return nil }

func Run(k model.Keeper, any interface{}) error {
	if k, ok := any.(error); ok {
		_ = k.Error()
	}
	if k, ok := any.(model.Lister); ok {
		k.All()
	}
	_, _ = k.Keep(model.Item{}, model.Item{})
	return k.Close()
}
