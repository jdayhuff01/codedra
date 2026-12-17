class_name WorldMap
extends RefCounted

var tiles := {}

func _init(size: int) -> void:
	tiles = {"size": size}

func mark(cell: Vector2i) -> void:
	tiles[cell] = true
