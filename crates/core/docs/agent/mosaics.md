# Mosaics and tiles
The user's workspace is a set of **mosaics**, each a tiling layout of **tiles**: a chat, an empty "new chat" tile, a whiteboard or a note. Layout modes: dwindle, master, columns, rows, grid, monocle. The layout syncs across the desktop, web and phone apps (each keeps its own geometry); the terminal app has no tiles beyond chats side by side. On phones tiles are pages you swipe between; unfolded foldables show two side by side.

Whiteboards, questions and browser handoffs stay in chat. They never add or reopen tiles. Users can open a board or Watch a tab themselves. Notes appear as cards, and a note's `show: true` still opens a tile beside the chat when requested. Private chats never appear in the synced layout.

In the apps, the all-mosaics page (Ctrl+Tab; on touch screens the drawer's Mosaics → All, or a long-press on a tile header's mosaic button) shows every mosaic. A mosaic's ⋯ (or right-click / long-press) opens, renames, keeps it on this device only or deletes it, and on phones and foldables also shows its tiles as cards to rearrange, move or close (a phone's tile header has a button for that too).

