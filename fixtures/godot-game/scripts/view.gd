extends Node3D

var game: Game

func _process(_delta: float) -> void:
	_draw_units()

func _draw_units() -> void:
	for cell in game.units:
		var at := Hex.center(cell)
		print(at)
