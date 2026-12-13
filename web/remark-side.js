// Which side of a selection the comment icon takes on a touch screen.
//
// The icon used to sit under the last line of the selection, 34 px down, so a thumb would never fight the browser's
// selection handles. On an iPhone that put it under the system edit menu — Copy, Look Up, Translate — which opened on
// the same side, so the larger of the two hid the smaller. Nicolas sent the picture of it.
//
// The system edit menu opens **above** the selection and only goes below when there is too little room up there. So the
// icon takes the other side: above when the selection sits high on the screen, below when it sits low. Reading the room
// on each side approximates that without needing to know where the menu actually went, which no web page can see.
//
// A mouse is left alone: a laptop drags and clicks with the same pointer, and the menu it gets is not in the way.
export function iconAbove({ lastTop, lastBottom, viewportHeight, touch }) {
  if (!touch) return false;
  if (!(viewportHeight > 0)) return false;
  const roomAbove = lastTop;
  const roomBelow = viewportHeight - lastBottom;
  // The menu wants the room above; it only drops when that room runs out. A tie leaves the icon where it has always been.
  return roomAbove < roomBelow;
}
