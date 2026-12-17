extends Node
## The menu and the connection.

const View := preload("res://scripts/view.gd")
var game: Game

func _ready() -> void:
	game = Game.new()
	game.setup(8)
	multiplayer.peer_connected.connect(_on_peer_connected)
	var start := Button.new()
	start.pressed.connect(func(): _begin())
	add_child(View.new())

func _on_peer_connected(id: int) -> void:
	game.request_move.rpc_id(1, Vector2i(0, 0), Vector2i(1, 0))

func _begin() -> void:
	game.setup(12)
