// The export page: Excalidraw's own scene builder, serializer and SVG export, run in the browser it needs.
import { convertToExcalidrawElements, exportToSvg, restoreElements, serializeAsJSON } from "@excalidraw/excalidraw";

/** A drawing's SVG, on a transparent background, in the light theme or Excalidraw's dark one. */
window.exportScene = async (text, dark) => {
  const scene = JSON.parse(text);
  const svg = await exportToSvg({
    elements: scene.elements,
    appState: { ...scene.appState, exportBackground: false, exportWithDarkMode: dark, exportEmbedScene: false },
    files: scene.files ?? {},
    exportPadding: 16,
  });
  return svg.outerHTML;
};

/**
 * A first `.excalidraw` scene for a drawing that does not exist yet: `elements`, whole Excalidraw elements such as a
 * library's figures, under the shapes, text and arrows `skeletons` describe. A text skeleton whose id `centres` names
 * is centred on that x once Excalidraw has measured it.
 */
window.draftScene = ({ skeletons, elements = [], centres = {} }) => {
  const drawn = convertToExcalidrawElements(skeletons, { regenerateIds: false }).map(element =>
    element.id in centres ? { ...element, x: centres[element.id] - element.width / 2 } : element,
  );
  return serializeAsJSON([...restoreElements(elements, null), ...drawn], { viewBackgroundColor: "#ffffff" }, {}, "local");
};
