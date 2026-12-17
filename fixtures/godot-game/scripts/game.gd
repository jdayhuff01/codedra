class_name Game
extends Node
## The rules. Only the host runs them.

signal changed
var units := {}
var map: WorldMap

func setup(size: int) -> void:
	map = WorldMap.new(size)
	_spawn(Vector2i(0, 0))

func _spawn(cell: Vector2i) -> void:
	units[cell] = Hex.center(cell)
	changed.emit()

@rpc("any_peer")
func request_move(from: Vector2i, to: Vector2i) -> void:
	if Hex.distance(from, to) > 1:
		return
	_spawn(to)
	map.mark(to)

func _process(delta: float) -> void:
	_tick(delta)

func _tick(delta: float) -> void:
	for cell in units:
		units[cell] += Vector2.ZERO * delta
