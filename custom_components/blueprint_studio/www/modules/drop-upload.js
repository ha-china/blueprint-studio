import { state } from './state.js';
import { eventBus } from './event-bus.js';
import { fetchWithAuth } from './api.js';
import { API_BASE } from './constants.js';
import { t } from './translations.js';
import { showToast, showConfirmDialog } from './ui.js';
import { startUploadProgress } from './zip-progress.js';
import { isSftpPath, parseSftpPath, getSftpConnectionDetails, refreshSftp } from './sftp.js';
import { uploadFileMultipart, uploadFileMultipartSftp } from './downloads-uploads.js';
import { collectDroppedEntries, snapshotExternalDrop, transferDroppedEntries } from './drop-upload-core.js';
import { beginUploadOperation, finishUploadOperation, beginTreeUpload, finishTreeUpload } from './upload-operation.js';
import { baselineTreeSnapshotAfterUpload } from './polling.js';

const escapeMarkup = value => String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const cancelled = () => { throw new DOMException('Upload cancelled', 'AbortError'); };

// Must run synchronously inside the drop handler, before DataTransfer expires.
export function handleExternalUploadDrop(dataTransfer, target) {
  try {
    const drop = snapshotExternalDrop(dataTransfer);
    if (drop.hasDirectory) {
      void processFolderDrop(drop.entries, target);
      return true;
    }
    if (drop.files.length) {
      eventBus.emit('ui:process-uploads', { files: drop.files, target });
      return true;
    }
  } catch (error) {
    showToast(t('toast.upload_folder_fail', { error: error.message }), 'error');
    return true;
  }
  return false;
}

export async function processFolderDrop(entries, targetFolder = null) {
  const isSftp = isSftpPath(targetFolder);
  const parsed = isSftp ? parseSftpPath(targetFolder) : null;
  const base = isSftp ? parsed.remotePath : (targetFolder ?? (state.lazyLoadingEnabled ? state.currentNavigationPath : state.currentFolderPath)) || '';
  const connection = isSftp ? getSftpConnectionDetails(parsed.connId) : null;
  const join = relative => base === '/' ? `/${relative}` : base ? `${base.replace(/\/+$/, '')}/${relative}` : relative;
  const controller = new AbortController();
  let completed = 0;
  let touched = false;
  let uncertain = false;
  let progress;
  let operationId;
  try {
    if (isSftp && !connection) throw new Error(t('transfer.sftp_connection_missing'));
    const confirmed = await showConfirmDialog({
      title: t('transfer.upload_files_title'),
      message: t('transfer.upload_question', { item: escapeMarkup(`${entries.length} entries → ${isSftp ? targetFolder : '/config/' + base}`) }),
      confirmText: t('menu.upload'), cancelText: t('modal.cancel_button'), isDanger: false,
    });
    if (!confirmed) return;
    if (!isSftp) { operationId = beginUploadOperation(); beginTreeUpload(); }
    progress = startUploadProgress({
      label: t('transfer.uploading'), totalFiles: 0,
      scope: isSftp ? t('transfer.sftp_connection', { id: parsed.connId }) : t('transfer.local_home_assistant'),
      target: isSftp ? base : `/config/${base}`,
      onCancel: () => controller.abort(),
      onRetry: () => processFolderDrop(entries, targetFolder),
    });
    const tree = await collectDroppedEntries(entries, controller.signal);
    const remoteAction = (action, path) => fetchWithAuth(API_BASE, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
      body: JSON.stringify({ action, path, connection, show_hidden: true }),
    });
    const list = async path => {
      const result = isSftp
        ? await remoteAction('sftp_list', path || '/')
        : await fetchWithAuth(`${API_BASE}?action=list_directory&path=${encodeURIComponent(path)}&show_hidden=true`, { signal: controller.signal });
      if (result.error || result.success === false || !Array.isArray(result.folders) || !Array.isArray(result.files)) {
        throw new Error(result.error || result.message || 'Unable to list destination');
      }
      if (isSftp && (result.symlink_metadata !== true || [...result.folders, ...result.files].some(item => typeof item.isSymlink !== 'boolean'))) {
        throw new Error('SFTP listing does not include symlink metadata; upload stopped.');
      }
      return result;
    };
    await transferDroppedEntries(tree, {
      signal: controller.signal,
      directory: async relative => {
        const path = join(relative);
        const slash = path.lastIndexOf('/');
        const parent = slash < 0 ? '' : path.slice(0, slash) || (isSftp ? '/' : '');
        const name = path.slice(slash + 1);
        const listing = await list(parent);
        const folder = listing.folders.find(item => item.name === name);
        const other = listing.files.find(item => item.name === name);
        if (other || folder?.isSymlink) throw new Error(`Destination is not a regular folder: ${path}`);
        if (folder) {
          const merge = await showConfirmDialog({
            title: t('modal.folder_exists_title'),
            message: t('modal.folder_exists_message', { name: escapeMarkup(path) }),
            confirmText: t('modal.merge'), cancelText: t('modal.cancel_button'), isDanger: false,
          });
          if (!merge || controller.signal.aborted) cancelled();
        } else {
          let result;
          try {
            result = isSftp ? await remoteAction('sftp_mkdir', path) : await fetchWithAuth(API_BASE, {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
              body: JSON.stringify({ action: 'create_folder', path, operation_id: operationId }),
            });
          } catch (error) {
            // A disconnected request can have committed on the server already.
            touched = true;
            uncertain = true;
            throw error;
          }
          if (!result?.success) throw new Error(result?.message || `Unable to create ${path}`);
          touched = true;
        }
        completed++;
        progress.update({ fileName: relative, fileIndex: completed, message: relative });
      },
      file: async (relative, file) => {
        const path = join(relative);
        const slash = path.lastIndexOf('/');
        const parent = slash < 0 ? '' : path.slice(0, slash) || (isSftp ? '/' : '');
        const listing = await list(parent);
        const existing = listing.files.find(item => item.name === path.slice(slash + 1));
        if (existing?.isSymlink) throw new Error(`Destination is a symbolic link: ${path}`);
        const onProgress = ({ loaded, total }) => progress.update({ fileName: relative, fileIndex: completed + 1, loaded, total });
        const send = overwrite => isSftp
          ? uploadFileMultipartSftp(connection, path, file, overwrite, onProgress, controller.signal)
          : uploadFileMultipart(path, file, overwrite, onProgress, controller.signal, operationId);
        const attempt = async overwrite => {
          try { return await send(overwrite); }
          catch (error) { touched = true; uncertain = true; throw error; }
        };
        let result = await attempt(false);
        if (result?.status === 409) {
          const overwrite = await showConfirmDialog({
            title: t('modal.file_exists_title'), message: t('modal.file_exists_message', { name: escapeMarkup(path) }),
            confirmText: t('modal.overwrite'), cancelText: t('modal.cancel_button'), isDanger: true,
          });
          if (!overwrite || controller.signal.aborted) cancelled();
          result = await attempt(true);
        }
        if (!result?.success) throw new Error(result?.message || `Unable to upload ${path}`);
        touched = true;
        completed++;
      },
    });
    progress.finish(t('transfer.upload_complete'));
    showToast(t('toast.upload_success'), 'success');
  } catch (error) {
    const detail = `${error?.message || String(error)} (${completed} completed)`;
    if (error?.name === 'AbortError' || controller.signal.aborted) {
      progress?.cancel(detail);
    } else {
      progress?.fail(t('transfer.upload_failed'), detail);
      showToast(t('toast.upload_folder_fail', { error: detail }), 'error', 8000);
    }
  } finally {
    if (operationId) finishUploadOperation(operationId, uncertain);
    if (operationId && touched) await baselineTreeSnapshotAfterUpload();
    const refreshLocal = operationId ? await finishTreeUpload(touched) : false;
    if ((isSftp && touched) || refreshLocal) {
      try {
        if (isSftp) await refreshSftp();
        else eventBus.emit('ui:reload-files', { force: true });
      } catch (error) {
        showToast(error?.message || String(error), 'warning');
      }
    }
  }
}
