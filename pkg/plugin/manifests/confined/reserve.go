//go:build unix && !race

package confined

// reserve is the room for memory that the runtime of Go maps and does not use.
const reserve = 256 << 20
