import { t } from './translations.js';
import { eventBus } from './event-bus.js';
import { handleExternalUploadDrop } from './drop-upload.js';
import { dropEffectForTransfer } from './drop-upload-core.js';
import { enableLongPressContextMenu } from './utils.js';
/** FILE-TREE.JS | Purpose: * Handles file tree rendering, folder expansion/collapse, drag & drop, */
import { state, elements, gitState } from './state.js';
import { fetchWithAuth, urlWithTicket } from './api.js';
import { API_BASE, STREAM_BASE, IMAGE_EXTENSIONS } from './constants.js';
import {
  showToast,
  showConfirmDialog
} from './ui.js';
import { getFileIcon, formatBytes, isMobile, isTouchDevice } from './utils.js';
import { saveSettings } from './settings.js';
import { setOverflowTooltip } from './tooltip.js';
import { isItemSelected, updateSelectionCount } from './selection.js';
import { refreshActivityRail } from './activity-rail.js';
import { classifyTreeError, renderTreeViewState } from './tree-view-state.js';
import { captureTreeViewContext, scheduleTreeViewContextRestore } from './tree-view-context.js';
import { configureTreeKeyboard, markTreeItem } from './tree-keyboard.js';
import { startOperationFeedback } from './feedback-service.js';
import { MAX_NAVIGATION_HISTORY, appendBoundedHistory } from './history-limits.js';

// Directory requests are scoped by path so a refresh/navigation cannot let an
// older response replace the contents requested most recently.
const directoryRequestControllers = new Map();
const directoryRequestSequences = new Map();

// Timer for debounced rendering
export let fileTreeRenderTimer = null;

// Timer for debounced content search
export let contentSearchTimer = null;

/**
 * Cancel any pending debounced search
 */
export function cancelPendingSearch() {
  if (contentSearchTimer) {
    clearTimeout(contentSearchTimer);
    contentSearchTimer = null;
  }
  state.explorerSearchLoading = false;
  updateExplorerSearchUI();
}

export function updateExplorerSearchUI(count = null) {
  const query = (state.searchQuery || "").trim();
  const hasQuery = query.length > 0;

  if (elements.fileSearch) {
    elements.fileSearch.style.opacity = state.explorerSearchLoading ? "0.7" : "1";
  }

  if (elements.fileSearchClear) {
    elements.fileSearchClear.classList.toggle("visible", hasQuery);
  }

  if (elements.btnFilenameSearch) {
    elements.btnFilenameSearch.classList.toggle("active", !state.contentSearchEnabled);
    elements.btnFilenameSearch.setAttribute("aria-pressed", state.contentSearchEnabled ? "false" : "true");
  }

  if (elements.btnContentSearch) {
    elements.btnContentSearch.classList.toggle("active", state.contentSearchEnabled);
    elements.btnContentSearch.setAttribute("aria-pressed", state.contentSearchEnabled ? "true" : "false");
  }

  if (elements.fileSearch) {
    const searchLabel = state.contentSearchEnabled
      ? t("sidebar.search_content_placeholder")
      : t("sidebar.search_names_placeholder");
    elements.fileSearch.placeholder = searchLabel;
    elements.fileSearch.setAttribute("aria-label", searchLabel);
  }

  updateExplorerFilterIcon();
  refreshActivityRail();

  if (!elements.fileSearchCount) return;

  if (!hasQuery) {
    elements.fileSearchCount.textContent = "";
    elements.fileSearchCount.title = "";
    return;
  }

  if (state.explorerSearchLoading) {
    elements.fileSearchCount.textContent = "...";
    elements.fileSearchCount.title = t("sidebar.searching");
    return;
  }

  if (typeof count === "number") {
    elements.fileSearchCount.textContent = String(count);
    elements.fileSearchCount.title = t("sidebar.search_results_count", { count });
  }
}

export function updateExplorerFilterIcon() {
  if (!elements.fileFilterIcon) return;

  const filter = state.fileTreeFilter || "all";
  const icons = {
    all: "filter_list",
    yaml: "data_object",
    python: "code",
    images: "image",
    modified: "edit",
  };

  elements.fileFilterIcon.textContent = icons[filter] || "filter_list";
  elements.fileFilterIcon.classList.toggle("active", filter !== "all");

  const filterLabel = document.getElementById("file-filter-label");
  const labels = {
    all: t("filter.all_files"),
    yaml: t("filter.yaml"),
    python: t("filter.python"),
    images: t("filter.images"),
    modified: t("filter.modified"),
  };
  if (filterLabel) filterLabel.textContent = labels[filter] || labels.all;
}

/**
 * Debounced file tree rendering
 */
export function debouncedRenderFileTree() {
  if (fileTreeRenderTimer) clearTimeout(fileTreeRenderTimer);
  fileTreeRenderTimer = setTimeout(() => {
    renderFileTree();
  }, 50);
}

/**
 * Debounced content search in file tree
 */
export function debouncedContentSearch() {
  if (contentSearchTimer) clearTimeout(contentSearchTimer);

  // Show loading state
  state.explorerSearchLoading = true;
  updateExplorerSearchUI();

  contentSearchTimer = setTimeout(() => {
    performContentSearch();
  }, 500); // 500ms debounce
}

/**
 * Debounced filename search in file tree
 */
export function debouncedFilenameSearch() {
  if (contentSearchTimer) clearTimeout(contentSearchTimer);

  // Show loading state
  state.explorerSearchLoading = true;
  updateExplorerSearchUI();

  contentSearchTimer = setTimeout(() => {
    performFilenameSearch();
  }, 300); // 300ms debounce (faster for filename search)
}

/**
 * Perform content search across all files using streaming NDJSON response.
 * Results appear in the tree as each file is matched — no waiting for full scan.
 */
export async function performContentSearch() {
  const query = state.searchQuery.trim();

  if (!query) {
    state.contentSearchResults = null;
    state.explorerSearchLoading = false;
    updateExplorerSearchUI();
    renderFileTree();
    return;
  }

  try {
    const url = await urlWithTicket(`${STREAM_BASE}?action=search_stream&query=${encodeURIComponent(query)}`);
    state.contentSearchResults = new Set();

    const response = await fetch(url);
    if (!response.ok || !response.body) {
      // Fall back to regular search if stream not available
      throw new Error("Stream unavailable");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      // If the user changed the query while streaming, abort
      if (state.searchQuery.trim() !== query) {
        reader.cancel();
        return;
      }

      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop(); // keep incomplete last line

      let hadNew = false;
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const result = JSON.parse(line);
          state.contentSearchResults.add(result.path);
          hadNew = true;
        } catch {
          // skip malformed line
        }
      }

      // Re-render incrementally as results arrive
      if (hadNew && state.searchQuery.trim() === query) {
        renderFileTree();
      }
    }
  } catch (e) {
    // Fallback: regular non-streaming search
    try {
      const results = await fetchWithAuth(API_BASE, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "global_search", query, case_sensitive: false, use_regex: false }),
      });
      if (state.searchQuery.trim() !== query) return;
      state.contentSearchResults = new Set(Array.isArray(results) ? results.map(r => r.path) : []);
    } catch (e2) {
      console.error("Content search failed", e2);
      state.contentSearchResults = new Set();
    }
  } finally {
    state.explorerSearchLoading = false;
    if (state.searchQuery.trim() === query) {
      renderFileTree();
    } else {
      updateExplorerSearchUI();
    }
  }
}

/**
 * Perform filename search across all files (lazy loading mode)
 */
export async function performFilenameSearch() {
  const query = state.searchQuery.trim().toLowerCase();

  if (!query) {
    state.contentSearchResults = null;
    state.explorerSearchLoading = false;
    updateExplorerSearchUI();
    renderFileTree();
    return;
  }

  try {
    // Load all files from backend
    const allFiles = await fetchWithAuth(API_BASE + "?action=list_files&show_hidden=" + state.showHidden);

    // If query changed while fetching (e.g. user cleared the box), discard results
    if (state.searchQuery.trim().toLowerCase() !== query) return;

    if (allFiles && Array.isArray(allFiles)) {
      const matchingPaths = allFiles
        .filter(file => file.name.toLowerCase().includes(query))
        .map(file => file.path);
      state.contentSearchResults = new Set(matchingPaths);
    } else {
      state.contentSearchResults = new Set();
    }
  } catch (e) {
    console.error("Filename search failed", e);
    state.contentSearchResults = new Set();
  } finally {
    state.explorerSearchLoading = false;
    // Only render if query still matches (user hasn't cleared)
    if (state.searchQuery.trim().toLowerCase() === query) {
      renderFileTree();
    } else {
      updateExplorerSearchUI();
    }
  }
}

/**
 * Build file tree structure from flat list
 */
export function buildFileTree(items) {
  const tree = {};

  items.forEach((item) => {
    const parts = item.path.split("/");
    let current = tree;

    parts.forEach((part, index) => {
      if (index === parts.length - 1) {
        // Last part - either a file or folder
        if (item.type === "file") {
          if (!current._files) current._files = [];
          current._files.push({ name: part, path: item.path });
        } else if (item.type === "folder") {
          // Create folder entry if it doesn't exist
          if (!current[part]) {
            current[part] = { _path: item.path };
          }
        }
      } else {
        // Intermediate folders in the path
        if (!current[part]) {
          current[part] = { _path: parts.slice(0, index + 1).join("/") };
        }
        current = current[part];
      }
    });
  });

  return tree;
}

// Performance constants
const RENDER_CHUNK_SIZE = 100; // Render 100 items at a time in virtual scroll mode

/**
 * Render the entire file tree
 */
export function renderFileTree() {
    if (!elements.fileTree) {
        console.warn("[FileTree] Cannot render: elements.fileTree is missing");
        return;
    }

  const treeContext = captureTreeViewContext(elements.fileTree);
  scheduleTreeViewContextRestore(elements.fileTree, treeContext);
  configureTreeKeyboard(elements.fileTree, {
    label: t("tree.local_label"),
    onRename: (item) => startInlineExplorerRename(item.dataset.path, item.dataset.isFolder === "true"),
  });

  let renderedSearchCount = null;

  // Clear current tree
  elements.fileTree.innerHTML = "";

  const localTreeState = state.localTreeViewState || { status: "idle", error: "" };
  if (localTreeState.status === "loading") {
    renderTreeViewState(elements.fileTree, {
      status: "loading",
      title: t("tree.loading_local"),
      copy: t("tree.loading_copy"),
    });
    return;
  }
  if (["permission", "unavailable", "error"].includes(localTreeState.status)) {
    renderTreeViewState(elements.fileTree, {
      status: localTreeState.status,
      title: t(localTreeState.status === "permission" ? "tree.permission_title" : "tree.unavailable_title"),
      copy: localTreeState.error || t("tree.unavailable_local_copy"),
      retryLabel: t("common.retry"),
      onRetry: () => eventBus.emit('ui:reload-files', { force: true }),
    });
    return;
  }

  // If search query is active and content search is disabled, use flat list filtered by search
  if (state.searchQuery && !state.contentSearchEnabled && !state.lazyLoadingEnabled) {
    const fragment = document.createDocumentFragment();
    const query = state.searchQuery.toLowerCase();
    
    // Combine folders and files for search
    const allItems = [...state.folders, ...state.files];
    const filtered = allItems.filter(item => 
      (item.name.toLowerCase().includes(query) ||
      item.path.toLowerCase().includes(query)) &&
      (item.type === "folder" || filePassesExplorerFilter(item.path))
    );

    filtered.forEach(item => {
      const treeItem = createTreeItem(item.name, 0, item.type === "folder", false, item.path, false,
        item.isSymlink ? (item.symlinkTarget || "") : null);
      
      treeItem.addEventListener("click", (e) => {
        if (e.target.closest(".tree-action-btn")) return;
        e.stopPropagation();
        if (item.type === "folder") {
          if (!state.expandedFolders.has(item.path)) {
            state.currentFolderPath = item.path;
            state.expandedFolders.add(item.path);
          } else {
            state.expandedFolders.delete(item.path);
          }
          renderFileTree();
        } else {
          eventBus.emit('file:open', { path: item.path });
          if (isMobile()) eventBus.emit('ui:hide-sidebar');
        }
      });

      treeItem.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        eventBus.emit('file:context-menu', { x: e.clientX, y: e.clientY, path: item.path, isFolder: item.type === "folder" });
      });
      enableLongPressContextMenu(treeItem);

      if (state.activeTab && state.activeTab.path === item.path) {
        treeItem.classList.add("active");
      }

      fragment.appendChild(treeItem);
    });

    elements.fileTree.appendChild(fragment);
    renderedSearchCount = filtered.length;
    renderExplorerSearchEmptyState(renderedSearchCount);
    updateExplorerSearchUI(renderedSearchCount);
    focusInlineExplorerInput();
    updateToggleAllButton();
    return;
  }

  // If content search results exist, show them as a flat list
  // In lazy loading mode, we always use this flat view for both filename and content search
  if (state.contentSearchResults && (state.contentSearchEnabled || state.lazyLoadingEnabled)) {
    const fragment = document.createDocumentFragment();
    const searchResults = Array.from(state.contentSearchResults).sort();
    let visibleResultCount = 0;

    searchResults.forEach((filePath) => {
      if (!filePassesExplorerFilter(filePath)) return;
      visibleResultCount += 1;
      const fileName = filePath.split("/").pop();
      const item = createTreeItem(fileName, 0, false, false, filePath);

      item.addEventListener("click", (e) => {
        if (e.target.closest(".tree-action-btn")) return;
        eventBus.emit('file:open', { path: filePath });
        if (isMobile()) eventBus.emit('ui:hide-sidebar');
      });

      item.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        eventBus.emit('file:context-menu', { x: e.clientX, y: e.clientY, path: filePath, isFolder: false });
      });
      enableLongPressContextMenu(item);

      if (state.activeTab && state.activeTab.path === filePath) {
        item.classList.add("active");
      }

      const tab = state.openTabs.find((t) => t.path === filePath);
      if (tab && tab.modified) {
        item.classList.add("modified");
      }

      fragment.appendChild(item);
    });

    elements.fileTree.appendChild(fragment);
    renderedSearchCount = visibleResultCount;
    renderExplorerSearchEmptyState(renderedSearchCount);
    updateExplorerSearchUI(renderedSearchCount);
    focusInlineExplorerInput();
    updateToggleAllButton();
    return; // Exit early - don't show folder navigation
  }

  // COLLAPSABLE TREE MODE: Classic expand/collapse tree (when treeCollapsableMode is enabled)
  if (state.treeCollapsableMode) {
    const fragment = document.createDocumentFragment();
    if (state.fileTree && Object.keys(state.fileTree).length > 0) {
      renderTreeLevel(state.fileTree, fragment, 0);
    }
    elements.fileTree.appendChild(fragment);
    if (!state.searchQuery && !elements.fileTree.querySelector(".tree-item[data-path]")) {
      renderTreeViewState(elements.fileTree, {
        status: "empty",
        title: t("tree.empty_title"),
        copy: t("tree.empty_local_copy"),
        append: true,
      });
    }
    if (state.searchQuery) {
      renderedSearchCount = elements.fileTree.querySelectorAll(".tree-item[data-path]").length;
      renderExplorerSearchEmptyState(renderedSearchCount);
    }
    updateExplorerSearchUI(renderedSearchCount);
    focusInlineExplorerInput();
    updateToggleAllButton();
    return;
  }

  // FOLDER NAVIGATION MODE: Show only current folder contents
  const currentPath = state.currentNavigationPath;
  const currentData = state.loadedDirectories.get(currentPath);

  if (!currentData) {
    if (state.failedDirectories.has(currentPath)) {
      const error = state.directoryErrors.get(currentPath) || t("tree.unavailable_local_copy");
      const status = classifyTreeError(error);
      renderTreeViewState(elements.fileTree, {
        status,
        title: t(status === "permission" ? "tree.permission_title" : "tree.unavailable_title"),
        copy: error,
        retryLabel: t("common.retry"),
        onRetry: () => {
          state.failedDirectories.delete(currentPath);
          state.directoryErrors.delete(currentPath);
          loadDirectory(currentPath);
        },
      });
      return;
    }

    // No data loaded yet — trigger load (e.g. on settings restore) and show spinner
    if (!state.loadingDirectories.has(currentPath)) {
      loadDirectory(currentPath); // fire-and-forget; re-renders in its finally block
    }
    const loadingItem = document.createElement("div");
    loadingItem.className = "loading-item";
    loadingItem.innerHTML = `
      <span class="ui-icon material-icons loading-spinner">sync</span>
      <span class="tree-name">${t("common.loading")}</span>
    `;
    elements.fileTree.appendChild(loadingItem);
    return;
  }

  const query = state.searchQuery.toLowerCase();
  
  // Prepare all items to render
  const itemsToRender = [];

  // 1. Add ".." back item if not at root
  if (currentPath !== "") {
    const parentPath = currentPath.includes("/") 
      ? currentPath.substring(0, currentPath.lastIndexOf("/")) 
      : "";
    itemsToRender.push({ name: "..", path: parentPath, isFolder: true, isBack: true });
  }

  if (isInlineCreateForLevel(currentPath)) {
    itemsToRender.push({ isInlineEdit: true, inlineEdit: state.inlineExplorerEdit });
  }

  // 2. Add folders
  currentData.folders.forEach(f => {
    if (!query || f.name.toLowerCase().includes(query)) {
      itemsToRender.push({ ...f, isFolder: true });
    }
  });

  // 3. Add files
  currentData.files.forEach(f => {
    let match = true;
    if (state.contentSearchResults) {
      match = state.contentSearchResults.has(f.path);
    } else if (query) {
      match = f.name.toLowerCase().includes(query);
    }
    if (match && filePassesExplorerFilter(f.path)) {
      itemsToRender.push({ ...f, isFolder: false });
    }
  });

  // Handle Virtual Scrolling / Incremental Rendering
  if (state.enableVirtualScroll && itemsToRender.length > RENDER_CHUNK_SIZE) {
    _renderIncremental(itemsToRender, 0);
  } else {
    const fragment = document.createDocumentFragment();
    itemsToRender.forEach(item => {
      fragment.appendChild(_createTreeItemFromMeta(item));
    });
    elements.fileTree.appendChild(fragment);
  }

  if (!state.searchQuery && !isInlineCreateForLevel(currentPath)
      && currentData.folders.length === 0 && currentData.files.length === 0) {
    renderTreeViewState(elements.fileTree, {
      status: "empty",
      title: t("tree.empty_title"),
      copy: t("tree.empty_local_copy"),
      append: true,
    });
  }

  renderedSearchCount = state.searchQuery
    ? itemsToRender.filter((item) => !item.isBack && !item.isInlineEdit).length
    : null;
  renderExplorerSearchEmptyState(renderedSearchCount);
  updateExplorerSearchUI(renderedSearchCount);

  focusInlineExplorerInput();
}

/**
 * Helper to render items in chunks to keep UI responsive
 */
function _renderIncremental(items, startIndex) {
  const fragment = document.createDocumentFragment();
  const endIndex = Math.min(startIndex + RENDER_CHUNK_SIZE, items.length);
  
  for (let i = startIndex; i < endIndex; i++) {
    fragment.appendChild(_createTreeItemFromMeta(items[i]));
  }
  
  elements.fileTree.appendChild(fragment);
  
  if (endIndex < items.length) {
    // Schedule next chunk
    requestAnimationFrame(() => {
      _renderIncremental(items, endIndex);
    });
  }
}

/**
 * Helper to create a tree item element from a metadata object
 */
function _createTreeItemFromMeta(itemMeta) {
  if (itemMeta.isInlineEdit) {
    return createInlineExplorerEditItem(itemMeta.inlineEdit, 0);
  }

  const { name, path, isFolder, isBack, isSymlink, symlinkTarget, size } = itemMeta;
  
  const treeItem = createTreeItem(name, 0, isFolder, false, path, false,
    isSymlink ? (symlinkTarget || "") : null);

  if (isFolder && !isBack) {
    treeItem.dataset.treeActivateEvent = isTouchDevice() ? "click" : "dblclick";
  }

  if (isBack) {
    treeItem.classList.add("back-item");
    treeItem.addEventListener("click", (e) => {
      if (e.target.closest(".tree-action-btn")) return;
      e.stopPropagation();
      navigateBack();
    });
  } else if (isFolder) {
    // Navigation for folders
    if (isTouchDevice()) {
      treeItem.addEventListener("click", (e) => {
        if (e.target.closest(".tree-action-btn")) return;
        e.stopPropagation();
        navigateToFolder(path);
      });
    } else {
      treeItem.addEventListener("dblclick", (e) => {
        if (e.target.closest(".tree-action-btn")) return;
        e.stopPropagation();
        navigateToFolder(path);
      });
    }
    
    treeItem.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      eventBus.emit('file:context-menu', { x: e.clientX, y: e.clientY, path, isFolder: true });
    });
    enableLongPressContextMenu(treeItem);
  } else {
    // Click for files
    treeItem.addEventListener("click", (e) => {
      if (e.target.closest(".tree-action-btn")) return;
      eventBus.emit('file:open', { path });
      if (isMobile()) eventBus.emit('ui:hide-sidebar');
    });

    treeItem.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      eventBus.emit('file:context-menu', { x: e.clientX, y: e.clientY, path, isFolder: false });
    });
    enableLongPressContextMenu(treeItem);

    if (state.activeTab && state.activeTab.path === path) {
      treeItem.classList.add("active");
    }

    const tab = state.openTabs.find((t) => t.path === path);
    if (tab && tab.modified) {
      treeItem.classList.add("modified");
    }
  }
  
  return treeItem;
}

/**
 * Render a level of the tree (recursive)
 */
export function renderTreeLevel(tree, container, depth) {
  const folders = Object.keys(tree)
    .filter((k) => !k.startsWith("_"))
    .sort();
  const files = (tree._files || []).sort((a, b) =>
    a.name.localeCompare(b.name)
  );

  const query = state.searchQuery.toLowerCase();
  const fragment = document.createDocumentFragment();
  const levelPath = tree._path || "";

  if (!query && isInlineCreateForLevel(levelPath)) {
    fragment.appendChild(createInlineExplorerEditItem(state.inlineExplorerEdit, depth));
  }

  // Render folders
  folders.forEach((folderName) => {
    const folderData = tree[folderName];
    const folderPath = folderData._path;

    if (query && !folderMatchesSearch(folderData, query)) {
      return;
    }

    // Auto-expand if searching and matches
    const isExpanded = state.expandedFolders.has(folderPath) || (query && folderMatchesSearch(folderData, query));
    const isLoading = state.loadingDirectories.has(folderPath);
    const folderMeta = state.folders.find(f => f.path === folderPath);
    const item = createTreeItem(folderName, depth, true, isExpanded, folderPath, isLoading,
      folderMeta?.isSymlink ? (folderMeta.symlinkTarget || "") : null);

    const activePath = state.treeCollapsableMode
      ? state.currentFolderPath
      : state.currentNavigationPath;
    if (activePath === folderPath) {
      item.classList.add("active");
    }

    item.addEventListener("click", (e) => {
      if (e.target.closest(".tree-action-btn")) return;
      e.stopPropagation();
      const isCurrentlyExpanded = state.expandedFolders.has(folderPath);
      if (state.treeCollapsableMode) {
        // Only update currentFolderPath when expanding — not when collapsing.
        // Changing it on collapse would shift the "active" folder context away
        // from where the user is, mirroring the same bug fixed for navigation mode.
        if (!isCurrentlyExpanded) {
          state.currentFolderPath = folderPath;
        }
      } else {
        // Only update navigation path when expanding — not when collapsing.
        // Setting currentNavigationPath while collapsing causes the tree to
        // switch view to that folder, making it look like everything collapsed.
        if (!isCurrentlyExpanded) {
          state.currentNavigationPath = folderPath;
        }
      }
      toggleFolder(folderPath);
    });

    // Context menu
    item.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      eventBus.emit('file:context-menu', { x: e.clientX, y: e.clientY, path: folderPath, isFolder: true });
    });
    enableLongPressContextMenu(item);

    fragment.appendChild(item);

    if (isExpanded && state.failedDirectories.has(folderPath)) {
      const error = state.directoryErrors.get(folderPath) || t("tree.unavailable_local_copy");
      const status = classifyTreeError(error);
      renderTreeViewState(fragment, {
        status,
        title: t(status === "permission" ? "tree.permission_title" : "tree.unavailable_title"),
        copy: error,
        retryLabel: t("common.retry"),
        onRetry: () => {
          state.failedDirectories.delete(folderPath);
          state.directoryErrors.delete(folderPath);
          loadDirectory(folderPath);
        },
        append: true,
        compact: true,
      });
    } else if (isExpanded && !isLoading) {
      // Only render children if expanded and not currently loading
      const childFolders = Object.keys(folderData).filter(k => !k.startsWith('_'));
      const childFiles = folderData._files || [];
      if (childFolders.length === 0 && childFiles.length === 0 && !isInlineCreateForLevel(folderPath)) {
        renderTreeViewState(fragment, {
          status: "empty",
          title: t("tree.empty_title"),
          copy: t("tree.empty_local_copy"),
          append: true,
          compact: true,
        });
      } else {
        renderTreeLevel(folderData, fragment, depth + 1);
      }
    } else if (isExpanded && isLoading) {
      // Show loading placeholder
      const loadingItem = document.createElement("div");
      loadingItem.className = "tree-item loading-item";
      loadingItem.style.setProperty('--depth', depth + 1);
      loadingItem.innerHTML = `
        <span class="ui-icon material-icons loading-spinner">sync</span>
        <span class="tree-name">${t("common.loading")}</span>
      `;
      fragment.appendChild(loadingItem);
    }
  });

  // Render files
  files.forEach((file) => {
    // If search results exist (from either content or filename search), filter by them
    if (state.contentSearchResults) {
      if (!state.contentSearchResults.has(file.path)) return;
    } else if (query && !file.name.toLowerCase().includes(query)) {
      return;
    }

    if (!filePassesExplorerFilter(file.path)) return;

    const fileMeta = state.files.find(f => f.path === file.path);
    const item = createTreeItem(file.name, depth, false, false, file.path, false,
      fileMeta?.isSymlink ? (fileMeta.symlinkTarget || "") : null);

    item.addEventListener("click", (e) => {
      if (e.target.closest(".tree-action-btn")) return;
      eventBus.emit('file:open', { path: file.path });
      if (isMobile()) eventBus.emit('ui:hide-sidebar');
    });

    // Context menu
    item.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      eventBus.emit('file:context-menu', { x: e.clientX, y: e.clientY, path: file.path, isFolder: false });
    });
    enableLongPressContextMenu(item);

    if (state.activeTab && state.activeTab.path === file.path) {
      item.classList.add("active");
    }

    const tab = state.openTabs.find((t) => t.path === file.path);
    if (tab && tab.modified) {
      item.classList.add("modified");
    }

    fragment.appendChild(item);
  });

  container.appendChild(fragment);
}

/**
 * Handle dropping multiple files/folders
 */
export async function handleFileDropMulti(sourcePaths, targetFolder) {
  // Filter out redundant moves (already in target folder)
  const pathsToMove = sourcePaths.filter(path => {
    const lastSlash = path.lastIndexOf("/");
    const currentFolder = lastSlash === -1 ? "" : path.substring(0, lastSlash);
    return currentFolder !== (targetFolder || "");
  });

  if (pathsToMove.length === 0) return;
  return confirmFileDropMulti(Object.freeze({
    paths: Object.freeze([...pathsToMove]),
    destination: targetFolder || '',
  }));
}

function moveDestinationLabel(destination) {
  return destination || t("modal.config_folder");
}

async function openMoveDestination(destination) {
  eventBus.emit('ui:switch-sidebar-view', 'explorer');
  if (!destination) return;
  const { revealAndOpenFile } = await import('./file-nav-helper.js');
  await revealAndOpenFile(destination, 'navigate');
}

function updateMovedTabs(moved) {
  let changed = false;
  for (const entry of moved) {
    const prefix = `${entry.source.replace(/\/+$/, '')}/`;
    for (const tab of state.openTabs) {
      if (tab.path === entry.source) {
        tab.path = entry.destination;
        tab.name = entry.destination.split('/').pop();
        changed = true;
      } else if (tab.path.startsWith(prefix)) {
        tab.path = `${entry.destination}/${tab.path.slice(prefix.length)}`;
        changed = true;
      }
    }
  }
  if (changed) eventBus.emit('ui:refresh-tabs');
}

async function confirmFileDropMulti(request) {
  const targetFolderDisplay = moveDestinationLabel(request.destination);
  const singleItem = request.paths.length === 1;

  const confirmed = await showConfirmDialog({
    title: t(singleItem ? "modal.move_item_title" : "modal.move_multi_title"),
    message: singleItem
      ? t("modal.move_item_message", { name: request.paths[0].split('/').pop(), target: targetFolderDisplay })
      : t("modal.move_multi_message", { count: request.paths.length, target: targetFolderDisplay }),
    confirmText: t(singleItem ? "modal.move_confirm" : "modal.move_multi_confirm"),
    cancelText: t("modal.cancel_button")
  });
  if (!confirmed) return false;
  return runFileDropMulti(request);
}

async function runFileDropMulti(request) {
  let retryPaths = request.paths;
  const sourcePreview = request.paths.slice(0, 3).join(', ');
  const target = `${request.paths.length} items: ${sourcePreview}${request.paths.length > 3 ? ` and ${request.paths.length - 3} more` : ''} -> ${moveDestinationLabel(request.destination)}`;
  const operation = startOperationFeedback({
    label: `Move ${request.paths.length} selected ${request.paths.length === 1 ? 'item' : 'items'}`,
    icon: 'drive_file_move',
    scope: 'Local Home Assistant workspace',
    target,
    message: `Moving items to ${moveDestinationLabel(request.destination)}...`,
    retry: () => confirmFileDropMulti(Object.freeze({
      paths: Object.freeze([...retryPaths]),
      destination: request.destination,
    })),
    open: () => openMoveDestination(request.destination),
    openLabel: 'Open Destination',
    openIcon: 'folder_open',
  });
  try {
    const response = await fetchWithAuth(API_BASE, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "move_multi",
        paths: request.paths,
        destination: request.destination
      }),
    });
    if (!response.success) throw new Error(response.message || response.error || 'Move request failed');

    const moved = Array.isArray(response.moved) ? response.moved : [];
    const skipped = Array.isArray(response.skipped) ? response.skipped : [];
    updateMovedTabs(moved);
    moved.forEach(entry => state.selectedItems.delete(entry.source));
    retryPaths = Object.freeze(skipped.map(entry => entry.path));
    if (state.selectionMode && state.selectedItems.size === 0) eventBus.emit('ui:toggle-selection');
    else updateSelectionCount();
    eventBus.emit('ui:reload-files', { force: true });
    eventBus.emit('git:refresh');

    if (skipped.length) {
      const detail = [
        moved.length ? `Moved:\n- ${moved.map(entry => `${entry.source} -> ${entry.destination}`).join('\n- ')}` : 'No items were moved.',
        `Skipped:\n- ${skipped.map(entry => `${entry.path}: ${entry.reason}`).join('\n- ')}`,
        moved.length ? 'Completed moves were not rolled back.' : '',
      ].filter(Boolean).join('\n\n');
      operation.fail(`Moved ${moved.length} of ${request.paths.length} items`, detail);
      showToast(t("toast.move_items_failed", { error: skipped[0].reason }), "error");
      return false;
    }

    operation.finish(`Moved ${moved.length} ${moved.length === 1 ? 'item' : 'items'}`, {
      detail: moved.map(entry => `${entry.source} -> ${entry.destination}`).join(' · '),
    });
    showToast(t("toast.moved_items", { count: moved.length }), "success");
    return true;
  } catch (error) {
    operation.fail('Could not move selected items', error.message);
    showToast(t("toast.move_items_failed", { error: error.message }), "error");
    return false;
  }
}

/**
 * Handle dropping a single file/folder
 */
export async function handleFileDrop(sourcePath, targetFolder) {
  if (sourcePath === targetFolder) return;

  const fileName = sourcePath.split("/").pop();
  const newPath = targetFolder ? `${targetFolder}/${fileName}` : fileName;

  // Check if moving into itself (for folders)
  if (targetFolder && (targetFolder === sourcePath || targetFolder.startsWith(sourcePath + "/"))) {
    showToast(t("toast.move_folder_itself"), "warning");
    return;
  }

  // Check if moving to same location
  const lastSlashIndex = sourcePath.lastIndexOf("/");
  const currentFolder = lastSlashIndex === -1 ? "" : sourcePath.substring(0, lastSlashIndex);
  const targetFolderNormalized = targetFolder || "";

  if (currentFolder === targetFolderNormalized) return;

  return confirmFileDrop(Object.freeze({
    source: sourcePath,
    destination: newPath,
    targetFolder: targetFolderNormalized,
  }));
}

async function confirmFileDrop(request) {
  const confirmed = await showConfirmDialog({
    title: t("modal.move_item_title"),
    message: t("modal.move_item_message", { name: request.source.split('/').pop(), target: moveDestinationLabel(request.targetFolder) }),
    confirmText: t("modal.move_confirm"),
    cancelText: t("modal.cancel_button")
  });
  if (!confirmed) return false;
  return runFileDrop(request);
}

async function runFileDrop(request) {
  const operation = startOperationFeedback({
    label: `Move ${request.source.split('/').pop()}`,
    icon: 'drive_file_move',
    scope: 'Local Home Assistant workspace',
    target: `${request.source} -> ${request.destination}`,
    message: `Moving to ${moveDestinationLabel(request.targetFolder)}...`,
    retry: () => confirmFileDrop(request),
    open: () => openMoveDestination(request.targetFolder),
    openLabel: 'Open Destination',
    openIcon: 'folder_open',
  });
  try {
    const data = await fetchWithAuth(API_BASE, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "rename",
        source: request.source,
        destination: request.destination
      }),
    });
    if (!data.success) {
      const message = data.message || data.error || 'Move request failed';
      operation.fail('Could not move item', message);
      showToast(t("toast.move_failed", { error: message }), "error");
      return false;
    }
    updateMovedTabs([{ source: request.source, destination: request.destination }]);
    operation.finish(`Moved to ${request.destination}`);
    showToast(t("toast.moved_successfully"), "success");
    eventBus.emit('ui:reload-files');
    eventBus.emit('git:refresh');
    return true;
  } catch (error) {
    operation.fail('Could not move item', error.message);
    showToast(t("toast.move_error", { error: error.message }), "error");
    return false;
  }
}

/**
 * Check if folder matches search query
 */
export function folderMatchesSearch(folder, query) {
  // Search results mode (content or filename search)
  if (state.contentSearchResults) {
    if (folder._files) {
      if (folder._files.some(f => state.contentSearchResults.has(f.path))) return true;
    }
    for (const key of Object.keys(folder)) {
      if (!key.startsWith("_") && folderMatchesSearch(folder[key], query)) return true;
    }
    return false;
  }

  // Standard Filename Search
  if (folder._files) {
    if (folder._files.some((f) => f.name.toLowerCase().includes(query))) {
      return true;
    }
  }

  for (const key of Object.keys(folder)) {
    if (!key.startsWith("_") && folderMatchesSearch(folder[key], query)) {
      return true;
    }
  }

  return false;
}

/**
 * Create a tree item element (file or folder)
 */
export function createTreeItem(name, depth, isFolder, isExpanded, itemPath = null, isLoading = false, symlinkTarget = null) {
  const inlineRename = state.inlineExplorerEdit?.mode === "rename" &&
    state.inlineExplorerEdit.path === itemPath;
  const item = document.createElement("div");
  item.className = inlineRename ? "tree-item inline-edit-item" : "tree-item";
  item.style.setProperty("--depth", depth);
  item.draggable = !inlineRename;
  item.tabIndex = -1;
  item.dataset.path = itemPath;
  item.dataset.isFolder = isFolder ? "true" : "false";
  markTreeItem(item, {
    folder: isFolder,
    expanded: isFolder && state.treeCollapsableMode ? isExpanded : null,
    activateEvent: "click",
  });

  // Checkbox for selection mode
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.className = "tree-item-checkbox";
  if (state.selectionMode) {
    checkbox.classList.add("visible");
    checkbox.checked = isItemSelected(itemPath);
  }

  // Prevent item click when clicking checkbox
  checkbox.addEventListener("click", (e) => {
    e.stopPropagation();
    eventBus.emit('ui:selection-change', { path: itemPath, checked: e.target.checked });
  });
  item.appendChild(checkbox);

  // In folder navigation mode (lazy loading), don't show chevrons
  // We navigate by double-clicking instead of expanding
  if (isFolder && state.treeCollapsableMode) {
    const chevron = document.createElement("div");
    chevron.className = `tree-chevron ${isExpanded ? "expanded" : ""}`;
    if (isLoading) {
      // Show spinning loader icon while loading
      chevron.innerHTML = '<span class="ui-icon material-icons loading-spinner">sync</span>';
    } else {
      chevron.innerHTML = '<span class="ui-icon material-icons">chevron_right</span>';
    }
    item.appendChild(chevron);
  } else if (state.treeCollapsableMode) {
    // Spacer for alignment if not a folder (only in tree mode)
    const spacer = document.createElement("div");
    spacer.className = "tree-chevron hidden";
    item.appendChild(spacer);
  }

  const fileIcon = getFileIcon(itemPath || name);
  const icon = document.createElement("div");
  icon.className = `tree-icon ${isFolder ? "folder" : fileIcon.class}`;
  icon.innerHTML = `<span class="ui-icon material-icons">${
    isFolder ? (isExpanded ? "folder_open" : "folder") : fileIcon.icon
  }</span>`;
  item.appendChild(icon);

  const label = document.createElement("span");
  label.className = "tree-name";
  if (inlineRename) {
    item.appendChild(createInlineExplorerInput(state.inlineExplorerEdit));
    return item;
  } else {
    applySearchHighlight(label, name);
    item.appendChild(label);
    if (itemPath) {
      item.setAttribute('aria-label', itemPath);
      setOverflowTooltip(item, itemPath, label);
    }
  }

  // Check if this is a symlink (passed directly from renderFileTree)
  // Symlink indicator
  if (symlinkTarget !== null) {
    const symlinkIcon = document.createElement("span");
    symlinkIcon.className = "ui-icon material-icons tree-symlink-badge";
    symlinkIcon.textContent = "link";
    symlinkIcon.style.fontSize = "14px";
    symlinkIcon.style.marginLeft = "4px";
    symlinkIcon.style.opacity = "0.8";
    if (symlinkTarget === "") {
      // Broken symlink
      symlinkIcon.style.color = "var(--error-color)";
      symlinkIcon.title = "Broken symlink";
    } else {
      symlinkIcon.style.color = "var(--accent-color)";
      symlinkIcon.title = `Symlink → ${symlinkTarget}`;
    }
    item.appendChild(symlinkIcon);
  }

  if (!isFolder && itemPath) {
    const gitBadge = getExplorerGitStatusBadge(itemPath);
    if (gitBadge) {
      const badge = document.createElement("span");
      badge.className = `tree-git-badge ${gitBadge.status}`;
      badge.textContent = gitBadge.label;
      badge.title = gitBadge.title;
      item.appendChild(badge);
    }
    const openTab = state.openTabs.find((tab) => tab.path === itemPath);
    const stateLabels = [gitBadge?.title];
    if (openTab?.modified && gitBadge?.status !== 'unsaved') stateLabels.push(t('sidebar.unsaved'));
    item.setAttribute('aria-label', [itemPath, ...stateLabels.filter(Boolean)].join(', '));
  }

  // File Size (if available)
  if (!isFolder && itemPath) {
    let fileData = state.files.find(f => f.path === itemPath);
    // For files in subdirectories (lazy loading), look in loadedDirectories cache
    if (!fileData && state.loadedDirectories) {
      const parentPath = itemPath.includes('/') ? itemPath.split('/').slice(0, -1).join('/') : '';
      const dirData = state.loadedDirectories.get(parentPath);
      if (dirData) {
        fileData = dirData.files.find(f => f.path === itemPath);
      }
    }
    if (fileData && typeof fileData.size === 'number') {
      const sizeLabel = document.createElement("span");
      sizeLabel.className = "tree-file-size";
      sizeLabel.textContent = formatBytes(fileData.size, 0);
      sizeLabel.style.fontSize = "11px";
      sizeLabel.style.color = "var(--text-muted)";
      sizeLabel.style.marginLeft = "8px";
      sizeLabel.style.flexShrink = "0";
      item.appendChild(sizeLabel);
    }
  }

  // Actions
  const actions = document.createElement("div");
  actions.className = "tree-item-actions";

  // Pin Button (Favorites)
  if (!state.selectionMode) {
    const isPinned = state.favoriteFiles.includes(itemPath);
    const pinBtn = document.createElement("button");
    pinBtn.className = "tree-action-btn";
    pinBtn.title = isPinned ? "Unpin" : "Pin to top";
    pinBtn.setAttribute("aria-label", pinBtn.title);
    pinBtn.innerHTML = `<span class="file-pin-icon ui-icon ui-icon--size-sm ${isPinned ? 'is-pinned' : ''} material-icons">push_pin</span>`;
    pinBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      eventBus.emit('file:toggle-favorite', { path: itemPath });
    });
    actions.appendChild(pinBtn);
  }

  // Diff Button - Only for modified files
  if (!isFolder && gitState.files.modified.includes(itemPath)) {
    const diffBtn = document.createElement("button");
    diffBtn.className = "tree-action-btn";
    diffBtn.title = "View Diff";
    diffBtn.setAttribute("aria-label", diffBtn.title);
    diffBtn.innerHTML = '<span class="ui-icon ui-icon--size-sm ui-icon--tone-warning material-icons">difference</span>';

    diffBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      eventBus.emit('git:show-diff', { path: itemPath });
    });
    actions.appendChild(diffBtn);
  }

  item.appendChild(actions);

  // Drag events
  item.addEventListener("dragstart", handleDragStart);
  item.addEventListener("dragover", handleDragOver);
  item.addEventListener("dragleave", handleDragLeave);
  item.addEventListener("drop", handleDrop);
  item.addEventListener("dragend", (e) => {
    e.currentTarget.classList.remove("dragging");
    elements.fileTree.classList.remove("drag-over-root");
  });

  return item;
}

function getExplorerGitStatusBadge(path) {
  if (!state.gitIntegrationEnabled) return null;
  if (!path) return null;

  if ((gitState.conflictFiles || []).includes(path)) {
    return { status: "conflict", label: "!", title: t("sidebar.conflict") };
  }

  if ((gitState.files.staged || []).includes(path)) {
    return { status: "staged", label: "S", title: t("sidebar.staged") };
  }

  if ((gitState.files.added || []).includes(path)) {
    return { status: "added", label: "A", title: t("sidebar.added") };
  }

  if ((gitState.files.untracked || []).includes(path)) {
    return { status: "untracked", label: "U", title: t("sidebar.untracked") };
  }

  if ((gitState.files.modified || []).includes(path)) {
    return { status: "modified", label: "M", title: t("sidebar.modified") };
  }

  if (state.openTabs.some((tab) => tab.path === path && tab.modified)) {
    return { status: "unsaved", label: "*", title: t("sidebar.unsaved") };
  }

  return null;
}

function isInlineCreateForLevel(levelPath) {
  return state.inlineExplorerEdit?.mode === "create" &&
    (state.inlineExplorerEdit.parentPath || "") === (levelPath || "");
}

function createInlineExplorerEditItem(edit, depth) {
  const item = document.createElement("div");
  item.className = "tree-item inline-edit-item";
  item.style.setProperty("--depth", depth);
  item.dataset.isFolder = edit.type === "folder" ? "true" : "false";

  if (state.treeCollapsableMode) {
    const spacer = document.createElement("div");
    spacer.className = "tree-chevron hidden";
    item.appendChild(spacer);
  }

  const icon = document.createElement("div");
  icon.className = `tree-icon ${edit.type === "folder" ? "folder" : "file-yaml"}`;
  icon.innerHTML = `<span class="ui-icon material-icons">${edit.type === "folder" ? "create_new_folder" : "note_add"}</span>`;
  item.appendChild(icon);
  item.appendChild(createInlineExplorerInput(edit));

  return item;
}

function createInlineExplorerInput(edit) {
  const wrap = document.createElement("div");
  wrap.className = "inline-edit-control";
  wrap.addEventListener("click", (e) => e.stopPropagation());
  wrap.addEventListener("dblclick", (e) => e.stopPropagation());
  wrap.addEventListener("contextmenu", (e) => e.stopPropagation());

  const input = document.createElement("input");
  input.className = "inline-edit-input";
  input.value = edit.value || "";
  input.placeholder = edit.type === "folder" ? "folder_name" : "filename.yaml";
  input.setAttribute("aria-label", edit.mode === "rename" ? "Rename item" : "Create item");
  wrap.appendChild(input);

  const rememberSelection = () => {
    if (state.inlineExplorerEdit === edit) {
      edit.value = input.value;
      edit.selectionStart = input.selectionStart;
      edit.selectionEnd = input.selectionEnd;
      edit.selectionDirection = input.selectionDirection;
    }
  };
  input.addEventListener("input", rememberSelection);
  input.addEventListener("select", rememberSelection);
  input.addEventListener("keyup", rememberSelection);
  input.addEventListener("click", rememberSelection);

  const confirmBtn = document.createElement("button");
  confirmBtn.className = "inline-edit-btn";
  confirmBtn.title = t("modal.confirm_button");
  confirmBtn.setAttribute("aria-label", confirmBtn.title);
  confirmBtn.innerHTML = '<span class="ui-icon material-icons">check</span>';
  confirmBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    submitInlineExplorerEdit();
  });
  wrap.appendChild(confirmBtn);

  const cancelBtn = document.createElement("button");
  cancelBtn.className = "inline-edit-btn";
  cancelBtn.title = t("modal.cancel_button");
  cancelBtn.setAttribute("aria-label", cancelBtn.title);
  cancelBtn.innerHTML = '<span class="ui-icon material-icons">close</span>';
  cancelBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    cancelInlineExplorerEdit();
  });
  wrap.appendChild(cancelBtn);

  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      submitInlineExplorerEdit();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      cancelInlineExplorerEdit();
    }
  });

  input.addEventListener("blur", () => {
    window.setTimeout(() => {
      if (!wrap.isConnected) return;
      if (!wrap.contains(document.activeElement) && state.inlineExplorerEdit === edit) {
        cancelInlineExplorerEdit();
      }
    }, 120);
  });

  return wrap;
}

function focusInlineExplorerInput() {
  if (!state.inlineExplorerEdit) return;
  window.setTimeout(() => {
    const edit = state.inlineExplorerEdit;
    if (!edit) return;
    const input = elements.fileTree?.querySelector(".inline-edit-input");
    if (!input) return;
    if (document.activeElement !== input) {
      input.focus();
    }
    if (edit.selectOnFocus) {
      edit.selectOnFocus = false;
      const value = input.value || "";
      const dotIndex = edit.type === "file" ? value.lastIndexOf(".") : -1;
      const end = dotIndex > 0 ? dotIndex : value.length;
      input.setSelectionRange(0, end);
      edit.selectionStart = 0;
      edit.selectionEnd = end;
      edit.selectionDirection = "none";
    } else if (Number.isInteger(edit.selectionStart) && Number.isInteger(edit.selectionEnd)) {
      input.setSelectionRange(edit.selectionStart, edit.selectionEnd, edit.selectionDirection || "none");
    }
  }, 0);
}

function normalizeExplorerName(name, type) {
  const clean = (name || "").trim();
  if (!clean || clean.includes("/") || clean.includes("\\")) return "";
  if (type === "file" && !clean.includes(".")) return `${clean}.yaml`;
  return clean;
}

function buildChildPath(parentPath, name) {
  return parentPath ? `${parentPath}/${name}` : name;
}

function explorerItemExists(path, isFolder) {
  const parentPath = path.includes("/") ? path.split("/").slice(0, -1).join("/") : "";
  const dirData = state.loadedDirectories?.get(parentPath);
  if (dirData) {
    const items = isFolder ? dirData.folders : dirData.files;
    if (items.some((item) => item.path === path)) return true;
  }

  const source = isFolder ? state.folders : state.files;
  return source.some((item) => item.path === path);
}

function filePassesExplorerFilter(path) {
  const filter = state.fileTreeFilter || "all";
  if (filter === "all") return true;

  const ext = (path.split(".").pop() || "").toLowerCase();
  if (filter === "yaml") return ext === "yaml" || ext === "yml";
  if (filter === "python") return ext === "py";
  if (filter === "images") return IMAGE_EXTENSIONS.has(ext);
  if (filter === "modified") {
    return gitState.files.modified.includes(path) ||
      gitState.files.added.includes(path) ||
      gitState.files.untracked.includes(path) ||
      gitState.files.staged.includes(path) ||
      state.openTabs.some((tab) => tab.path === path && tab.modified);
  }

  return true;
}

function renderExplorerSearchEmptyState(count) {
  if (!state.searchQuery || count !== 0 || state.explorerSearchLoading || !elements.fileTree) return;

  const emptyItem = document.createElement("div");
  emptyItem.className = "explorer-search-empty";
  emptyItem.innerHTML = `
    <span class="ui-icon material-icons">search_off</span>
    <span>${t("sidebar.search_no_results")}</span>
  `;
  elements.fileTree.appendChild(emptyItem);
}

function applySearchHighlight(label, name) {
  const query = (state.searchQuery || "").trim();
  if (!query) {
    label.textContent = name;
    return;
  }

  const lowerName = name.toLowerCase();
  const lowerQuery = query.toLowerCase();
  const index = lowerName.indexOf(lowerQuery);

  if (index === -1) {
    label.textContent = name;
    return;
  }

  label.textContent = "";
  label.appendChild(document.createTextNode(name.slice(0, index)));

  const mark = document.createElement("mark");
  mark.className = "tree-search-highlight";
  mark.textContent = name.slice(index, index + query.length);
  label.appendChild(mark);

  label.appendChild(document.createTextNode(name.slice(index + query.length)));
}

export function startInlineExplorerCreate(type, parentPath = null) {
  const targetParent = parentPath ?? (state.lazyLoadingEnabled && !state.treeCollapsableMode
    ? (state.currentNavigationPath || "")
    : (state.currentFolderPath || ""));

  state.searchQuery = "";
  state.contentSearchResults = null;
  if (elements.fileSearch) elements.fileSearch.value = "";

  if (state.treeCollapsableMode && targetParent) {
    expandPathAncestors(targetParent);
    state.currentFolderPath = targetParent;
  } else if (!state.treeCollapsableMode) {
    state.currentNavigationPath = targetParent;
    if (!state.loadedDirectories.has(targetParent) && !state.loadingDirectories.has(targetParent)) {
      loadDirectory(targetParent);
    }
  }

  state.inlineExplorerEdit = {
    mode: "create",
    type,
    parentPath: targetParent,
    value: type === "folder" ? "new_folder" : "new_file.yaml",
    selectOnFocus: true,
  };

  renderFileTree();
}

export function startInlineExplorerRename(path, isFolder) {
  if (!path) return;

  const parentPath = path.includes("/") ? path.split("/").slice(0, -1).join("/") : "";
  if (state.treeCollapsableMode && parentPath) {
    expandPathAncestors(parentPath);
  } else if (!state.treeCollapsableMode && parentPath !== state.currentNavigationPath) {
    state.currentNavigationPath = parentPath;
    if (!state.loadedDirectories.has(parentPath) && !state.loadingDirectories.has(parentPath)) {
      loadDirectory(parentPath);
    }
  }

  state.inlineExplorerEdit = {
    mode: "rename",
    type: isFolder ? "folder" : "file",
    path,
    parentPath,
    value: path.split("/").pop(),
    selectOnFocus: true,
  };

  renderFileTree();
}

export function cancelInlineExplorerEdit() {
  if (!state.inlineExplorerEdit) return;
  state.inlineExplorerEdit = null;
  renderFileTree();
}

async function submitInlineExplorerEdit() {
  const edit = state.inlineExplorerEdit;
  if (!edit) return;

  const input = elements.fileTree?.querySelector(".inline-edit-input");
  if (input && state.inlineExplorerEdit === edit) {
    edit.value = input.value;
  }
  const name = normalizeExplorerName(input?.value, edit.type);
  if (!name) {
    showToast(edit.type === "folder" ? t("toast.please_enter_a_folder_name") : t("toast.please_enter_a_file_name"), "warning");
    input?.focus();
    return;
  }

  if (edit.mode === "create") {
    const newPath = buildChildPath(edit.parentPath || "", name);
    const exists = explorerItemExists(newPath, edit.type === "folder");
    if (exists) {
      const confirm = await showConfirmDialog({
        title: edit.type === "folder" ? t("modal.new_folder_title") : t("modal.new_file_title"),
        message: t("modal.file_exists_message", { name }),
        confirmText: t("modal.overwrite"),
        cancelText: t("modal.cancel_button"),
        isDanger: true
      });
      if (!confirm) return;
    }

    state.inlineExplorerEdit = null;
    renderFileTree();
    if (edit.type === "folder") {
      eventBus.emit("folder:create", { path: newPath });
    } else {
      eventBus.emit("file:create", { path: newPath, content: "", noOpen: false, overwrite: true });
    }
    return;
  }

  const oldName = edit.path.split("/").pop();
  if (name === oldName) {
    cancelInlineExplorerEdit();
    return;
  }

  const newPath = buildChildPath(edit.parentPath || "", name);
  const exists = explorerItemExists(newPath, edit.type === "folder");
  if (exists) {
    const confirm = await showConfirmDialog({
      title: edit.type === "folder" ? t("modal.rename_folder_title") : t("modal.rename_file_title"),
      message: t("modal.file_exists_message", { name }),
      confirmText: t("modal.overwrite"),
      cancelText: t("modal.cancel_button"),
      isDanger: true
    });
    if (!confirm) return;
  }

  state.inlineExplorerEdit = null;
  renderFileTree();
  eventBus.emit("file:rename", { oldPath: edit.path, newPath, overwrite: true });
}

function expandPathAncestors(path) {
  const parts = (path || "").split("/").filter(Boolean);
  let current = "";
  parts.forEach((part) => {
    current = current ? `${current}/${part}` : part;
    state.expandedFolders.add(current);
  });
}

/**
 * Handle drag start
 */
export function handleDragStart(e) {
  const path = e.currentTarget.dataset.path;
  if (!path || path === ".git" || path === ".gitignore") {
    e.preventDefault();
    return;
  }

  // If dragged item is selected, we move all selected items
  if (state.selectionMode && state.selectedItems.has(path)) {
    const paths = Array.from(state.selectedItems);
    e.dataTransfer.setData("application/x-blueprint-studio-multi", JSON.stringify(paths));
  }

  e.dataTransfer.setData("text/plain", path);
  e.dataTransfer.effectAllowed = "move";
  e.currentTarget.classList.add("dragging");
}

/**
 * Handle drag over
 */
export function handleDragOver(e) {
  e.preventDefault();
  e.dataTransfer.dropEffect = dropEffectForTransfer(e.dataTransfer);

  const item = e.currentTarget.closest(".tree-item");
  if (item) {
    item.classList.add("drag-over");
  } else if (e.currentTarget === elements.fileTree || e.currentTarget.id === 'file-tree') {
    elements.fileTree.classList.add("drag-over-root");
  }
}

/**
 * Handle drag leave
 */
export function handleDragLeave(e) {
  const item = e.currentTarget.closest(".tree-item");
  if (item) {
    item.classList.remove("drag-over");
  } else if (e.currentTarget === elements.fileTree) {
    elements.fileTree.classList.remove("drag-over-root");
  }
}

/**
 * Handle drop
 */
export async function handleDrop(e) {
  e.preventDefault();
  e.stopPropagation();

  const item = e.currentTarget.closest(".tree-item");
  if (item) {
    item.classList.remove("drag-over");
  }
  elements.fileTree.classList.remove("drag-over-root");

  const multiData = e.dataTransfer.getData("application/x-blueprint-studio-multi");
  const sourcePath = e.dataTransfer.getData("text/plain");
  const itemPath = item ? item.dataset.path : null;

  // Determine target folder
  let targetFolder = null;
  
  if (item) {
    const isFolder = item.dataset.isFolder === "true";
    if (isFolder) {
      targetFolder = itemPath;
    } else {
      // Drop onto a file - target its parent folder
      const lastSlash = itemPath.lastIndexOf("/");
      targetFolder = lastSlash === -1 ? "" : itemPath.substring(0, lastSlash);
    }
  } else if (state.lazyLoadingEnabled) {
    // If dropped on empty space in navigation mode, target the current folder
    targetFolder = state.currentNavigationPath || "";
  }

  // Case 1: External File Upload
  if (handleExternalUploadDrop(e.dataTransfer, targetFolder)) {
    return;
  }

  // Case 2: Internal Multi-Move
  if (multiData) {
    const paths = JSON.parse(multiData);
    await handleFileDropMulti(paths, targetFolder);
    return;
  }

  // Case 3: Internal Single Move
  if (sourcePath) {
    await handleFileDrop(sourcePath, targetFolder);
  }
}

/**
 * Toggle folder expansion
 */
/**
 * Navigate into a folder (show only its contents)
 */
export async function navigateToFolder(folderPath) {
  // Add current path to history before navigating
  if (state.currentNavigationPath !== folderPath) {
    appendBoundedHistory(state.navigationHistory, state.currentNavigationPath, MAX_NAVIGATION_HISTORY);
  }

  state.currentNavigationPath = folderPath;

  // Load folder contents if not already loaded
  if (!state.loadedDirectories.has(folderPath)) {
    await loadDirectory(folderPath);
  }

  // Render current folder
  renderFileTree();
  updateFolderNavigationBreadcrumb();
  updateNavigationBackButton();

  eventBus.emit("settings:save");
}

/**
 * Navigate back to previous folder
 */
export async function navigateBack() {
  if (state.navigationHistory.length === 0) return;

  const previousPath = state.navigationHistory.pop();
  state.currentNavigationPath = previousPath;

  if (!state.loadedDirectories.has(previousPath)) {
    await loadDirectory(previousPath);
  }

  renderFileTree();
  updateFolderNavigationBreadcrumb();
  updateNavigationBackButton();

  eventBus.emit("settings:save");
}

function bindBreadcrumbButton(element, label, action) {
  element.type = "button";
  element.setAttribute("aria-label", label);
  element.addEventListener("click", action);
}

/**
 * Update folder navigation breadcrumb
 */
export function updateFolderNavigationBreadcrumb() {
  const breadcrumb = document.getElementById("explorer-breadcrumb");
  if (!breadcrumb) return;

  breadcrumb.innerHTML = "";

  // Home (root)
  const homeItem = document.createElement("button");
  homeItem.className = `breadcrumb-item breadcrumb-home ${state.currentNavigationPath === "" ? "active" : ""}`;
  homeItem.dataset.path = "";
  homeItem.innerHTML = `
    <span class="ui-icon material-icons">home</span>
    <span class="breadcrumb-text">${t("sidebar.home")}</span>
  `;
  const navigateHome = () => navigateToFolder("");
  bindBreadcrumbButton(homeItem, t("sidebar.home"), navigateHome);
  
  // Drag and drop for breadcrumb home
  homeItem.addEventListener("dragover", (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    homeItem.classList.add("drag-over");
  });
  homeItem.addEventListener("dragleave", () => homeItem.classList.remove("drag-over"));
  homeItem.addEventListener("drop", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    homeItem.classList.remove("drag-over");
    const sourcePath = e.dataTransfer.getData("text/plain");
    if (sourcePath) await handleFileDrop(sourcePath, "");
  });

  breadcrumb.appendChild(homeItem);

  // Path segments
  if (state.currentNavigationPath) {
    const parts = state.currentNavigationPath.split("/");
    let currentPath = "";

    parts.forEach((part, index) => {
      // Add separator
      const separator = document.createElement("span");
      separator.className = "breadcrumb-separator";
      separator.textContent = "›";
      breadcrumb.appendChild(separator);

      // Add breadcrumb item
      currentPath = currentPath ? `${currentPath}/${part}` : part;
      const isLast = index === parts.length - 1;
      const itemPath = currentPath; // Capture for closure

      const item = document.createElement("button");
      item.className = `breadcrumb-item ${isLast ? "active" : ""}`;
      item.dataset.path = itemPath;
      item.textContent = part;

      bindBreadcrumbButton(item, part, () => navigateToFolder(itemPath));

      // Drag and drop for breadcrumb parts
      item.addEventListener("dragover", (e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        item.classList.add("drag-over");
      });
      item.addEventListener("dragleave", () => item.classList.remove("drag-over"));
      item.addEventListener("drop", async (e) => {
        e.preventDefault();
        e.stopPropagation();
        item.classList.remove("drag-over");
        const sourcePath = e.dataTransfer.getData("text/plain");
        if (sourcePath) await handleFileDrop(sourcePath, itemPath);
      });

      breadcrumb.appendChild(item);
    });
  }
}

/**
 * Update navigation back button state
 */
export function updateNavigationBackButton() {
  const backBtn = document.getElementById("btn-nav-back");
  if (!backBtn) return;

  if (state.navigationHistory.length > 0) {
    backBtn.disabled = false;
  } else {
    backBtn.disabled = true;
  }
}

export async function toggleFolder(path) {
  // Guard against rapid double-clicks while loading
  if (state.loadingDirectories && state.loadingDirectories.has(path)) return;

  if (state.expandedFolders.has(path)) {
    // Collapse folder
    state.expandedFolders.delete(path);
    saveSettings();
    renderFileTree();
  } else {
    // Expand folder
    state.expandedFolders.add(path);
    saveSettings();

    // LAZY LOADING: Load directory contents if not already loaded
    if (state.lazyLoadingEnabled) {
      const cachedDirectory = state.loadedDirectories.get(path);
      if (cachedDirectory) {
        updateFileTreeWithLoadedDirectory(
          path,
          cachedDirectory.folders || [],
          cachedDirectory.files || []
        );
        renderFileTree();
      } else {
        await loadDirectory(path);
      }
    } else {
      renderFileTree();
    }
  }
}

/**
 * Load directory contents on demand (LAZY LOADING)
 */
export async function loadDirectory(path) {
  if (state.loadingDirectories.has(path)) {
    // Already loading, skip
    return;
  }

  try {
    directoryRequestControllers.get(path)?.abort();
    const controller = new AbortController();
    directoryRequestControllers.set(path, controller);
    const sequence = (directoryRequestSequences.get(path) || 0) + 1;
    directoryRequestSequences.set(path, sequence);

    state.loadingDirectories.add(path);
    state.failedDirectories.delete(path);
    state.directoryErrors.delete(path);

    // Show loading indicator
    renderFileTree(); // Re-render to show spinner


    const result = await fetchWithAuth(
      `${API_BASE}?action=list_directory&path=${encodeURIComponent(path)}&show_hidden=${state.showHidden}`
      , { signal: controller.signal }
    );

    if (controller.signal.aborted || directoryRequestSequences.get(path) !== sequence) return;


    if (result.error) {
      console.warn(`Directory not accessible (${path}):`, result.error);
      // Directory no longer exists — clean up stale state
      state.failedDirectories.add(path);
      state.directoryErrors.set(path, result.error);
      state.loadedDirectories.delete(path);

      let modified = false;
      if (state.expandedFolders) {
        for (const folder of Array.from(state.expandedFolders)) {
          if (folder === path || folder.startsWith(path + "/")) {
            state.expandedFolders.delete(folder);
            state.failedDirectories.add(folder);
            state.directoryErrors.set(folder, result.error);
            state.loadedDirectories.delete(folder);
            modified = true;
          }
        }
      }

      if (modified) {
        saveSettings();
      }
      return;
    }

    // Cache the loaded directory contents
    state.loadedDirectories.set(path, {
      folders: result.folders || [],
      files: result.files || []
    });
    state.failedDirectories.delete(path);
    state.directoryErrors.delete(path);


    // Update file tree structure (add loaded items)
    updateFileTreeWithLoadedDirectory(path, result.folders || [], result.files || []);

    // Prefetch child folders in background so expand is instant
    const childFolders = result.folders || [];
    for (const folder of childFolders) {
      const childPath = path ? `${path}/${folder.name}` : folder.name;
      if (!state.loadedDirectories.has(childPath) && !state.loadingDirectories.has(childPath)) {
        const childSequence = (directoryRequestSequences.get(childPath) || 0) + 1;
        directoryRequestSequences.set(childPath, childSequence);
        fetchWithAuth(
          `${API_BASE}?action=list_directory&path=${encodeURIComponent(childPath)}&show_hidden=${state.showHidden}`
        ).then(childResult => {
          if (childResult && !childResult.error && directoryRequestSequences.get(childPath) === childSequence) {
            state.loadedDirectories.set(childPath, {
              folders: childResult.folders || [],
              files: childResult.files || []
            });
            updateFileTreeWithLoadedDirectory(childPath, childResult.folders || [], childResult.files || []);
          }
        }).catch(() => {});
      }
    }

  } catch (error) {
    if (error?.name === "AbortError") return;
    console.error(`Error loading directory ${path}:`, error);
    state.failedDirectories.add(path);
    state.directoryErrors.set(path, error.message || String(error));
    showToast(t("toast.load_folder_error", { error: error.message }), "error");
  } finally {
    directoryRequestControllers.delete(path);
    state.loadingDirectories.delete(path);
    renderFileTree();
  }
}

/**
 * Update file tree structure with newly loaded directory contents
 */
function updateFileTreeWithLoadedDirectory(parentPath, folders, files) {
  // Navigate to parent folder in tree
  const parts = parentPath ? parentPath.split("/") : [];
  let current = state.fileTree;

  for (const part of parts) {
    if (!current[part]) {
      current[part] = { _path: parentPath };
    }
    current = current[part];
  }

  const nextFolderNames = new Set(folders.map(folder => folder.name));

  // Remove stale child folders that no longer exist in this directory.
  Object.keys(current)
    .filter(key => !key.startsWith("_"))
    .forEach(key => {
      if (!nextFolderNames.has(key)) {
        delete current[key];
      }
    });

  // Add folders
  folders.forEach(folder => {
    const existingNode = current[folder.name] && typeof current[folder.name] === "object"
      ? current[folder.name]
      : {};
    current[folder.name] = existingNode;
    current[folder.name]._path = folder.path;
    current[folder.name]._childCount = folder.childCount || 0;
  });

  current._files = files.map(file => ({ name: file.name, path: file.path, size: file.size }));
  current._loaded = true;
}

/**
 * Update toggle all button state
 */
export function updateToggleAllButton() {
  if (elements.btnToggleAll) {
    const icon = elements.btnToggleAll.querySelector('.material-icons');
    if (state.expandedFolders.size > 0) {
      elements.btnToggleAll.title = "Collapse All";
      icon.textContent = "unfold_less";
    } else {
      elements.btnToggleAll.title = "Expand All";
      icon.textContent = "unfold_more";
    }
  }
}

/**
 * Collapse all folders — works in both tree and navigation modes
 */
export async function collapseAllFolders() {
  // Collapsable tree mode: clear expanded set and re-render
  if (state.treeCollapsableMode) {
    state.expandedFolders.clear();
    renderFileTree();
    return;
  }

  // Folder navigation mode (default/lazy loading): collapse all expanded folders
  // without navigating away — just clear the expanded set and re-render in place.
  state.expandedFolders.clear();
  renderFileTree();
}
