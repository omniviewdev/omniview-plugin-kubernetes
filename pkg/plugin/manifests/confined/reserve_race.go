//go:build unix && race

package confined

// The race detector maps several times the memory that it watches.
const reserve = 8 << 30
