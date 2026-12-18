// The export page: Excalidraw's own scene builder, serializer and SVG export, run in the browser it needs.
import { convertToExcalidrawElements, exportToSvg, serializeAsJSON } from "@excalidraw/excalidraw";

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

/** A first `.excalidraw` scene from element skeletons, for a drawing that does not exist yet. */
window.draftScene = skeletons =>
  serializeAsJSON(convertToExcalidrawElements(skeletons, { regenerateIds: false }), { viewBackgroundColor: "#ffffff" }, {}, "local");
