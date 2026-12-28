// The export page: Excalidraw's own scene builder, serializer and SVG export, run in the browser it needs.
import { convertToExcalidrawElements, exportToSvg, loadFromBlob, restoreElements, serializeAsJSON } from "@excalidraw/excalidraw";

/** The scene a picture holds, as Excalidraw's JSON. */
window.readScene = async svg => {
  const { elements, appState, files } = await loadFromBlob(new Blob([svg], { type: "image/svg+xml" }), null, null);
  return serializeAsJSON(elements, appState, files, "local");
};

/**
 * A scene's SVG, on a transparent background: in the light theme with the scene inside it, or in Excalidraw's dark one
 * without.
 */
window.exportScene = async (text, dark) => {
  const scene = JSON.parse(text);
  const svg = await exportToSvg({
    elements: scene.elements,
    appState: { ...scene.appState, exportBackground: false, exportWithDarkMode: dark, exportEmbedScene: !dark },
    files: scene.files ?? {},
    exportPadding: 16,
  });
  return svg.outerHTML;
};

/**
 * The first scene of a drawing that does not exist yet: `elements`, whole Excalidraw elements such as a library's
 * figures, under the shapes, text and arrows `skeletons` describe. A text skeleton whose id `centres` names is centred
 * on that x. The first conversion only tells which fonts to load: Excalidraw measures a text right once its font is
 * there, and its editor cuts a text off at the width measured.
 */
window.draftScene = async ({ skeletons, elements = [], centres = {} }) => {
  const convert = () => convertToExcalidrawElements(skeletons, { regenerateIds: false });
  const svg = await exportToSvg({ elements: convert(), files: {} });
  document.head.append(svg.querySelector("style"));
  await Promise.all([...document.fonts].map(font => font.load()));
  const drawn = convert().map(element =>
    element.id in centres ? { ...element, x: centres[element.id] - element.width / 2 } : element,
  );
  return serializeAsJSON([...restoreElements(elements, null), ...drawn], { viewBackgroundColor: "#ffffff" }, {}, "local");
};
