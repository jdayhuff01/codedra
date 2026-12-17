class_name Hex
extends RefCounted
## Hex grid maths.

const SIZE := 32.0

static func center(cell: Vector2i) -> Vector2:
	return Vector2(cell.x * SIZE, cell.y * SIZE)

static func distance(a: Vector2i, b: Vector2i) -> int:
	return absi(a.x - b.x) + absi(a.y - b.y)
