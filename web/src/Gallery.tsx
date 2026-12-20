import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, albumMembers, bytes, date, web } from './api';
import type { Album, Page, Photo } from './api';
import { Confirm, Empty, ErrorBox, FormModal, Icon, Modal, Preview } from './ui';
import { emptyPhotoQuery, hasPhotoFilters, photoQueryParams } from '../../src/web/gallery-query';
import { AppLink, CoverLink } from './AppLink';
import { PhotoFilters } from './PhotoFilters';
import { Download } from './Download';
import { ShareDialog } from './Share';
import { useTimeline } from './useTimeline';
import type { MapGalleryScope } from './useTimeline';
import { TimelineNav } from './TimelineNav';
import type { TimelineAnchor } from './timeline-state';
import { hasPhotoCoordinates } from '../../src/photo-info';
import { reconcilePhotoLocations } from './photo-selection';
import {
  PhotoMetadataInfo,
  EditPhotoMetadata,
  CorrectPhotoTime,
  type ReportLocation,
} from './PhotoMetadata';
import { PhotoViewer, type ViewerMove } from './PhotoViewer';
import { usePhotoSelection } from './usePhotoSelection';
import { AlbumTransfer, type AlbumSnapshot } from './AlbumTransfer';
import { albumList, type AlbumOrder } from './album-list';
import { EditPhotoLabels } from './PhotoLabels';

type Changed = (message: string) => void;
function PhotoCard({
  photo,
  selected,
  select,
  open,
  quickFavorite,
  disabled = false,
}: {
  photo: Photo;
  selected: boolean;
  select: (shift: boolean) => void;
  open: (shift: boolean) => void;
  quickFavorite?: () => void;
  disabled?: boolean;
}) {
  return (
    <article
      className={`photo-tile ${selected ? 'selected' : ''}`}
      data-photo-id={photo.id}
      data-photo-time={photo.fileCreatedAt}
    >
      <Preview id={photo.id} name={photo.originalFileName} />
      <button
        className="photo-open"
        aria-label={`查看 ${photo.originalFileName}`}
        disabled={disabled}
        onClick={(event) => open(event.shiftKey)}
        onMouseDown={(event) => {
          if (event.shiftKey) event.preventDefault();
        }}
      />
      <button
        className="photo-select"
        aria-label={`${selected ? '取消选择' : '选择'} ${photo.originalFileName}`}
        aria-pressed={selected}
        disabled={disabled}
        onClick={(event) => select(event.shiftKey)}
        onMouseDown={(event) => {
          if (event.shiftKey) event.preventDefault();
        }}
      >
        {selected ? <Icon name="check" size={15} /> : <span />}
      </button>
      {quickFavorite && !photo.isTrashed && (
        <button
          type="button"
          className={`photo-quick-fav ${photo.isFavorite ? 'active' : ''}`}
          aria-label={`${photo.isFavorite ? '取消收藏' : '收藏'} ${photo.originalFileName}`}
          aria-pressed={photo.isFavorite}
          disabled={disabled}
          onClick={(event) => {
            event.stopPropagation();
            quickFavorite();
          }}
        >
          <Icon name="heart" size={14} />
        </button>
      )}
      <div className="photo-badges">
        {photo.rating !== null && (
          <span className="rating-badge" aria-label={`评分 ${photo.rating} 星`}>
            ★ {photo.rating}
          </span>
        )}
        {photo.isArchived && (
          <span className="archive-badge">
            <Icon name="archive" size={11} />
            归档
          </span>
        )}
        {photo.livePhotoVideoId && (
          <span className="live-badge">
            <Icon name="play" size={11} />
            LIVE
          </span>
        )}
        {photo.isFavorite && !quickFavorite && (
          <span className="favorite-badge">
            <Icon name="heart" size={14} />
          </span>
        )}
      </div>
      <span className="photo-filename">{photo.originalFileName}</span>
    </article>
  );
}
export function Picker({
  title,
  close,
  submit,
}: {
  title: string;
  close: () => void;
  submit: (ids: string[]) => Promise<void>;
}) {
  const [items, setItems] = useState<Photo[]>([]),
    [query, setQuery] = useState(emptyPhotoQuery),
    [cursor, setCursor] = useState<string | null>(null),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [loading, setLoading] = useState(false);
  const { selected, setSelected, toggle } = usePhotoSelection(items, setError);
  const loadVersion = useRef(0);
  async function load(next?: string) {
    const version = ++loadVersion.current;
    setLoading(true);
    setError('');
    try {
      const page = await api<Page<Photo>>(
        `${web}/assets?view=library&${photoQueryParams(query)}${next ? '&cursor=' + encodeURIComponent(next) : ''}`,
      );
      if (version !== loadVersion.current) return;
      setItems((prev) => (next ? [...prev, ...page.items] : page.items));
      setCursor(page.nextCursor);
    } catch (e) {
      if (version === loadVersion.current) setError((e as Error).message);
    } finally {
      if (version === loadVersion.current) setLoading(false);
    }
  }
  useEffect(() => {
    setItems([]);
    setCursor(null);
    setSelected(new Set());
    void load();
    return () => {
      loadVersion.current++;
    };
  }, [query]);
  return (
    <Modal title={title} close={close} wide busy={busy}>
      <div className="form-body picker-body">
        <p className="muted">选择已备份的照片 · 已选 {selected.size} 项（最多 1000 项）</p>
        <PhotoFilters apply={setQuery} disabled={busy} />
        <ErrorBox
          error={error}
          retry={() => {
            setSelected(new Set());
            void load();
          }}
        />
        <div className="photo-grid picker-grid">
          {items.map((p) => (
            <PhotoCard
              key={p.id}
              photo={p}
              selected={selected.has(p.id)}
              open={(shift) => toggle(p.id, shift)}
              select={(shift) => toggle(p.id, shift)}
              disabled={busy}
            />
          ))}
        </div>
        {!loading && !error && !items.length && (
          <Empty title={hasPhotoFilters(query) ? '没有符合条件的照片' : '还没有照片'}>
            {hasPhotoFilters(query)
              ? '请调整搜索条件，或点击“重置”查看全部照片。'
              : '请先通过 App 备份照片。'}
          </Empty>
        )}
        {loading && <p className="muted">正在加载…</p>}
        {cursor && !error && (
          <button disabled={loading || busy} onClick={() => void load(cursor)}>
            加载更多照片
          </button>
        )}
      </div>
      <footer className="modal-actions">
        <button onClick={close} disabled={busy}>
          取消
        </button>
        <button
          className="primary"
          disabled={!selected.size || busy || loading}
          onClick={async () => {
            setBusy(true);
            setError('');
            try {
              await submit([...selected]);
              close();
            } catch (e) {
              setError((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? '正在添加…' : `添加 ${selected.size || ''} 张照片`}
        </button>
      </footer>
    </Modal>
  );
}

function Viewer({
  photo,
  reportLocation,
  previous,
  next,
  close,
  favorite,
  remove,
  addAlbum,
  loading,
  error,
  retry,
  edit,
  moveAlbum,
  cover,
  isCover = false,
  busy = false,
  inAlbum = false,
  archive,
  labels,
}: {
  photo: Photo;
  reportLocation?: ReportLocation;
  previous?: ViewerMove;
  next?: ViewerMove;
  close: () => void;
  favorite: () => void;
  remove: () => void;
  addAlbum: () => void;
  loading: boolean;
  error: string;
  retry: () => void;
  edit: () => void;
  moveAlbum?: () => void;
  cover?: () => void;
  isCover?: boolean;
  busy?: boolean;
  inAlbum?: boolean;
  archive: () => void;
  labels: () => void;
}) {
  const [info, setInfo] = useState(false),
    [play, setPlay] = useState(false),
    [videoError, setVideoError] = useState(false);
  useEffect(() => {
    setPlay(false);
    setVideoError(false);
  }, [photo.id]);
  return (
    <PhotoViewer
      id={photo.id}
      name={photo.originalFileName}
      close={close}
      previous={previous}
      next={next}
      loading={loading}
      error={error}
      retry={retry}
      onStartSlideshow={() => {
        setInfo(false);
        setPlay(false);
      }}
      onKeyShortcut={(key, act) => {
        const lower = key.toLowerCase();
        if (lower === 'i') {
          setInfo((v) => !v);
        } else if (!photo.isTrashed) {
          if (lower === 'l') act(favorite);
          else if (lower === 'a' && !busy && !loading) act(archive);
          else if (lower === 't' && !busy && !loading) act(labels);
          else if (lower === 'e') act(edit);
          else if (key === 'Delete' || key === 'Backspace') act(remove);
        }
      }}
      video={
        play && photo.livePhotoVideoId ? (
          <div className="video-wrap">
            <video
              key={photo.id}
              controls
              playsInline
              autoPlay
              preload="metadata"
              src={`/api/assets/${photo.livePhotoVideoId}/video/playback`}
              onError={() => setVideoError(true)}
            />
            {videoError && (
              <p role="alert">当前浏览器无法播放此 MOV，请下载原件后使用兼容的播放器查看。</p>
            )}
            <button onClick={() => setPlay(false)}>返回照片</button>
          </div>
        ) : undefined
      }
      sidebar={
        info ? (
          <aside className="photo-info">
            <div className="photo-info-header">
              <h3>照片信息</h3>
              <button
                type="button"
                className="icon-button"
                aria-label="关闭详情"
                onClick={() => setInfo(false)}
              >
                <Icon name="close" size={16} />
              </button>
            </div>
            {!photo.isTrashed && (
              <div className="photo-info-quick">
                <button type="button" onClick={edit}>
                  <Icon name="edit" size={14} />
                  编辑资料
                </button>
                <button type="button" disabled={busy || loading} onClick={labels}>
                  <Icon name="tag" size={14} />
                  标签与评分
                </button>
              </div>
            )}
            <dl>
              <dt>文件名</dt>
              <dd>{photo.originalFileName}</dd>
              <dt>拍摄时间</dt>
              <dd>{date(photo.fileCreatedAt)}</dd>
              <dt>归档状态</dt>
              <dd>{photo.isArchived ? '已归档' : '未归档'}</dd>
              <dt>标签</dt>
              <dd className="photo-label-summary">
                {photo.tags.length ? (
                  <span className="info-tag-list">
                    {photo.tags.map((t) => (
                      <span key={t} className="info-tag-chip">
                        {t}
                      </span>
                    ))}
                  </span>
                ) : (
                  '未设置'
                )}
              </dd>
              <dt>评分</dt>
              <dd>
                {photo.rating === null
                  ? '未评分'
                  : `${'★'.repeat(photo.rating)} (${photo.rating} 星)`}
              </dd>
              <dt>尺寸</dt>
              <dd>
                {photo.width} × {photo.height}
              </dd>
              <dt>格式 / 大小</dt>
              <dd>
                {photo.originalMimeType.replace('image/', '').toUpperCase()} · {bytes(photo.bytes)}
              </dd>
              {photo.deletedAt && (
                <>
                  <dt>删除时间</dt>
                  <dd>{date(photo.deletedAt)}</dd>
                </>
              )}
              {photo.livePhotoVideoId && (
                <>
                  <dt>动态照片</dt>
                  <dd>照片与 MOV 原件已配对。播放取决于浏览器支持。</dd>
                </>
              )}
            </dl>
            <PhotoMetadataInfo
              key={photo.id + ':' + photo.fileCreatedAt}
              id={photo.id}
              report={reportLocation}
            />
          </aside>
        ) : undefined
      }
      actions={(act) => (
        <>
          {!photo.isTrashed && (
            <>
              <button
                onClick={() => act(favorite)}
                className={photo.isFavorite ? 'is-favorite' : ''}
                title="快捷键：L"
              >
                <Icon name="heart" />
                {photo.isFavorite ? '取消收藏' : '收藏'}
              </button>
              <button onClick={() => act(addAlbum)}>
                <Icon name="album" />
                {inAlbum ? '复制到相册' : '加入相册'}
              </button>
              {moveAlbum && (
                <button disabled={busy} onClick={() => act(moveAlbum)}>
                  <Icon name="right" />
                  移动到相册
                </button>
              )}
              {cover && (
                <button disabled={busy || isCover} onClick={() => act(cover)}>
                  <Icon name="star" />
                  {isCover ? '已是封面' : '设为封面'}
                </button>
              )}
              <button onClick={() => act(edit)} title="快捷键：E">
                <Icon name="edit" />
                编辑资料
              </button>
              <button disabled={busy || loading} onClick={() => act(labels)} title="快捷键：T">
                <Icon name="tag" />
                标签与评分
              </button>
              <button disabled={busy || loading} onClick={() => act(archive)} title="快捷键：A">
                <Icon name="archive" />
                {photo.isArchived ? '取消归档' : '归档照片'}
              </button>
              <button className="viewer-danger-btn" onClick={() => act(remove)} title="快捷键：Del">
                <Icon name="trash" />
                删除
              </button>
            </>
          )}
          <a className="button" href={photo.downloadPath} onClick={() => act(() => undefined)}>
            <Icon name="download" />
            下载原件
          </a>
          {photo.livePhotoVideoId && (
            <>
              <button onClick={() => act(() => setPlay(true))}>
                <Icon name="play" />
                播放动态
              </button>
              <a
                className="button"
                href={`${photo.downloadPath}?component=motion`}
                onClick={() => act(() => undefined)}
              >
                <Icon name="download" />
                下载 MOV
              </a>
            </>
          )}
          <button
            onClick={() => act(() => setInfo((v) => !v))}
            aria-pressed={info}
            title="快捷键：I"
          >
            <Icon name="info" />
            详情
          </button>
        </>
      )}
    />
  );
}

export function Gallery({
  view,
  albumId = '',
  refresh,
  changed,
  ownerId,
  entryKey,
  memory,
  location,
}: {
  view: string;
  albumId?: string;
  refresh: number;
  changed: Changed;
  ownerId: string;
  entryKey: string;
  memory?: { date: string; year: number; timeZone: string };
  location?: MapGalleryScope;
}) {
  const timeline = useTimeline(view, albumId, refresh, ownerId, entryKey, memory, location);
  const sourceView = location?.mapView ?? view;
  const { items, query, cursor, previousCursor, loading, error, setError } = timeline;
  const viewerAnchor = useRef<TimelineAnchor | null>(null);
  const viewerRequest = useRef(0);
  const { selected, setSelected, toggle } = usePhotoSelection(items, setError);
  const [opened, setOpened] = useState<Photo | null>(null),
    [album, setAlbum] = useState<Album | null>(null),
    [dialog, setDialog] = useState(''),
    [targets, setTargets] = useState<string[]>([]),
    [busy, setBusy] = useState(false);
  const [locations, setLocations] = useState(new Map<string, boolean>());
  const rememberLocation = useCallback<ReportLocation>((photo) => {
    setLocations((current) => new Map(current).set(photo.id, hasPhotoCoordinates(photo)));
  }, []);
  const reportLocation = query.hasCoordinates === 'all' ? undefined : rememberLocation;
  // Keep the current viewer open, even if reading its EXIF changes membership.
  // Reconcile all photos viewed before restoring the list and month counts.
  useLayoutEffect(() => {
    if (opened || !locations.size) return;
    const change = reconcilePhotoLocations(query.hasCoordinates, locations, selected, targets);
    setLocations(new Map());
    if (change) {
      // A late extraction can invalidate a batch confirmation opened after closing the viewer.
      if (change.dismissAction) close();
      setSelected(change.selected);
      timeline.refreshAfterExclusion(change.excluded, viewerAnchor.current);
    }
  }, [opened, locations, query.hasCoordinates]);
  const [gridDensity, setGridDensity] = useState<'compact' | 'standard' | 'large'>('standard');
  const [gridAspect, setGridAspect] = useState<'square' | 'ratio'>('square');
  const title = location
    ? '此区域的照片'
    : memory
      ? `${memory.year} 年的这一天`
      : view === 'photos'
        ? '照片'
        : view === 'favorites'
          ? '收藏'
          : view === 'archive'
            ? '归档'
            : view === 'trash'
              ? '回收站'
              : (album?.albumName ?? '相册');
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (document.querySelector('dialog[open]')) return;
      const target = event.target as HTMLElement;
      const inInput = Boolean(target.closest('input,textarea,select,[contenteditable="true"]'));
      if (event.key === '/' && !inInput) {
        const searchInput = timeline.root.current?.querySelector<HTMLInputElement>(
          '.photo-filters input[name="q"]',
        );
        if (searchInput) {
          event.preventDefault();
          searchInput.focus();
          searchInput.select();
        }
      } else if (event.key === 'Escape' && !inInput && selected.size > 0) {
        event.preventDefault();
        setSelected(new Set());
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selected.size, setSelected, timeline.root]);
  useEffect(() => {
    viewerRequest.current++;
    let live = true;
    if (albumId)
      api<Album>(`/api/albums/${albumId}`)
        .then((value) => {
          if (live) setAlbum(value);
        })
        .catch((e: Error) => {
          if (live) setError(e.message);
        });
    return () => {
      live = false;
    };
  }, [albumId, refresh]);
  useEffect(() => {
    viewerRequest.current++;
    setOpened(null);
    setSelected(new Set());
  }, [query]);
  useEffect(() => {
    if (opened && !loading && !items.some((photo) => photo.id === opened.id)) setOpened(null);
  }, [items, loading]);
  useLayoutEffect(() => {
    const root = timeline.root.current;
    if (!root) return;
    root.style.setProperty('--timeline-top', '64px');
  }, [selected.size > 0]);
  async function moveViewer(side: 'previous' | 'next') {
    if (!opened || loading) return false;
    const request = ++viewerRequest.current;
    const index = items.findIndex((photo) => photo.id === opened.id);
    const candidate = items[index + (side === 'previous' ? -1 : 1)];
    if (candidate) {
      setOpened(candidate);
      return true;
    }
    const page = await timeline.more(side);
    if (request !== viewerRequest.current) return false;
    const photo = side === 'previous' ? page.at(-1) : page[0];
    if (photo) {
      setOpened(photo);
      return true;
    }
    return false;
  }
  function openPhoto(photo: Photo) {
    viewerRequest.current++;
    viewerAnchor.current = timeline.captureAnchor();
    setOpened(photo);
  }
  function closePhoto() {
    viewerRequest.current++;
    setOpened(null);
    timeline.restoreAnchor(viewerAnchor.current);
  }
  function ask(kind: string, ids = [...selected]) {
    viewerRequest.current++;
    setTargets(ids);
    setDialog(kind);
  }
  function selectDay(photos: Photo[]) {
    const next = new Set(selected),
      allSelected = photos.every((photo) => next.has(photo.id));
    for (const photo of photos) {
      if (allSelected) next.delete(photo.id);
      else next.add(photo.id);
    }
    if (next.size > 1000) {
      setError('所选照片：每次最多 1000 项，请先取消部分选择或分批操作');
      return;
    }
    setSelected(next);
  }
  async function favorite(ids: string[], value: boolean) {
    setBusy(true);
    setError('');
    try {
      await api('/api/assets', 'PUT', { ids, isFavorite: value });
      if (opened && ids.includes(opened.id)) setOpened({ ...opened, isFavorite: value });
      changed(value ? '已加入收藏' : '已取消收藏');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function setCover(id: string) {
    setBusy(true);
    setError('');
    try {
      await api(`/api/albums/${albumId}`, 'PATCH', { albumThumbnailAssetId: id });
      changed('相册封面已更新');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function archivePhotos(ids: string[], archived: boolean) {
    if (busy || !ids.length) return;
    setBusy(true);
    setError('');
    try {
      const result = await api<{ processed: number; changed: number; unchanged: number }>(
        `${web}/archive`,
        'PATCH',
        { ids, archived, version: timeline.version },
      );
      if (opened) closePhoto();
      setSelected(new Set());
      changed(
        `${result.changed} 张照片已${archived ? '归档' : '取消归档'}${result.unchanged ? `；另有 ${result.unchanged} 张状态未变` : ''}`,
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const groups = new Map<string, Photo[]>();
  for (const p of items) {
    const key = new Date(view === 'trash' ? p.deletedAt! : p.fileCreatedAt).toLocaleDateString(
      'zh-CN',
      { year: 'numeric', month: 'long', day: 'numeric' },
    );
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(p);
  }
  const done = (message: string) => {
    setOpened(null);
    setSelected(new Set());
    changed(message);
  };
  function close() {
    setDialog('');
    setTargets([]);
  }
  return (
    <div ref={timeline.root} className={timeline.enabled ? 'timeline-gallery' : undefined}>
      <div className="page-heading">
        <div>
          <p className="eyebrow">
            {location
              ? 'PHOTOS BY LOCATION'
              : view === 'memories'
                ? 'ON THIS DAY'
                : view === 'trash'
                  ? 'TRASH'
                  : view === 'album'
                    ? 'PERSONAL ALBUM'
                    : view === 'favorites'
                      ? 'FAVORITES'
                      : view === 'archive'
                        ? 'ARCHIVE'
                        : 'YOUR PHOTO LIBRARY'}
          </p>
          <h1>{title}</h1>
          <p className="muted">
            {location
              ? '浏览所选位置范围内的照片；搜索、筛选与排序继续限定在此区域内。'
              : memory
                ? `${Number(memory.date.slice(0, 4)) - memory.year} 年前的 ${Number(memory.date.slice(5, 7))} 月 ${Number(memory.date.slice(8))} 日 · 按当前时区回看，归档与回收站照片不在此显示。`
                : view === 'photos'
                  ? '值得珍藏的日常，在这里慢慢回看。'
                  : view === 'favorites'
                    ? '把喜欢的瞬间，放在一起。'
                    : view === 'archive'
                      ? '从主时间线收起，仍保留在收藏、相册和已有分享中；取消归档后按原拍摄时间返回。'
                      : view === 'trash'
                        ? '已删除的照片仍可恢复，永久删除后无法找回。'
                        : album?.description || '让每一段回忆，都有自己的位置。'}
          </p>
        </div>
        <div className="heading-actions">
          {album && (
            <>
              <button disabled={loading || busy} onClick={() => setDialog('share-album')}>
                <Icon name="link" />
                分享整本相册
              </button>
              <button disabled={loading || busy} onClick={() => setDialog('download-album')}>
                <Icon name="download" />
                下载整本相册
              </button>
              <button onClick={() => setDialog('edit-album')}>编辑相册</button>
              <button className="primary" onClick={() => setDialog('picker')}>
                <Icon name="plus" />
                添加照片
              </button>
            </>
          )}
          {view === 'trash' && (
            <>
              <button disabled={loading} onClick={() => ask('restore-all')}>
                全部恢复
              </button>
              <button className="danger" disabled={loading} onClick={() => ask('empty')}>
                清空回收站
              </button>
            </>
          )}
        </div>
      </div>
      <PhotoFilters
        apply={timeline.apply}
        initialQuery={query}
        disabled={busy}
        trash={view === 'trash'}
        locatedOnly={view === 'map'}
        extraActions={
          <div className="gallery-view-controls" role="group" aria-label="视图布局控制">
            <div className="segmented-control" role="group" aria-label="网格大小">
              {(
                [
                  ['compact', '紧凑'],
                  ['standard', '标准'],
                  ['large', '大图'],
                ] as const
              ).map(([mode, label]) => (
                <button
                  type="button"
                  key={mode}
                  className={gridDensity === mode ? 'active' : ''}
                  aria-pressed={gridDensity === mode}
                  onClick={() => setGridDensity(mode)}
                >
                  {label}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="aspect-toggle-btn"
              onClick={() => setGridAspect((a) => (a === 'square' ? 'ratio' : 'square'))}
              title={gridAspect === 'square' ? '切换为宽幅卡片' : '切换为方格卡片'}
            >
              <Icon name="grid" size={15} />
              <span>{gridAspect === 'square' ? '方格' : '宽幅'}</span>
            </button>
          </div>
        }
      />
      {view === 'photos' && (query.q || query.tag || query.rating !== 'all') && (
        <p className="fine-print">文件名、标签或评分筛选也包含已归档照片，卡片会标记归档状态。</p>
      )}
      {timeline.enabled && (
        <TimelineNav
          months={timeline.months}
          active={timeline.activeMonth}
          disabled={busy || loading}
          jump={timeline.jump}
        />
      )}
      {selected.size > 0 && (
        <div className="selection-toolbar" role="toolbar" aria-label="批量操作工具栏">
          <div className="selection-count-pill">
            <strong>已选择 {selected.size} 项</strong>
            <button
              type="button"
              className="selection-clear-btn"
              onClick={() => setSelected(new Set())}
              title="按 Esc 也可取消选择"
            >
              取消选择
            </button>
          </div>
          <div className="selection-actions-group">
            <button disabled={busy || loading} onClick={() => ask('download')}>
              <Icon name="download" size={16} />
              打包下载
            </button>
            {view === 'trash' ? (
              <>
                <button onClick={() => ask('restore')}>
                  <Icon name="refresh" size={15} />
                  恢复所选
                </button>
                <button className="danger" onClick={() => ask('purge')}>
                  <Icon name="trash" size={15} />
                  永久删除
                </button>
              </>
            ) : (
              <>
                <button disabled={busy || loading} onClick={() => ask('share')}>
                  <Icon name="link" size={16} />
                  分享所选
                </button>
                <button
                  disabled={busy}
                  onClick={() => void favorite([...selected], sourceView !== 'favorites')}
                >
                  <Icon name="heart" size={15} />
                  {sourceView === 'favorites' ? '取消收藏' : '收藏'}
                </button>
                <button disabled={busy || loading} onClick={() => ask('album')}>
                  <Icon name="album" size={15} />
                  {albumId ? '复制到相册' : '加入相册'}
                </button>
                {sourceView !== 'archive' && (
                  <button
                    disabled={busy || loading}
                    onClick={() => void archivePhotos([...selected], true)}
                  >
                    <Icon name="archive" size={15} />
                    归档所选
                  </button>
                )}
                <button
                  disabled={busy || loading}
                  onClick={() => void archivePhotos([...selected], false)}
                >
                  取消归档
                </button>
                {albumId && (
                  <button disabled={busy || loading} onClick={() => ask('move-album')}>
                    移动到相册
                  </button>
                )}
                <button disabled={busy || loading} onClick={() => ask('correct-time')}>
                  <Icon name="clock" size={15} />
                  修正拍摄时间
                </button>
                <button disabled={busy || loading} onClick={() => ask('labels')}>
                  <Icon name="tag" size={15} />
                  标签与评分
                </button>
                {albumId && <button onClick={() => ask('remove-album')}>移出相册</button>}
                {albumId && selected.size === 1 && (
                  <button disabled={busy} onClick={() => void setCover([...selected][0])}>
                    设为封面
                  </button>
                )}
                <button className="danger" onClick={() => ask('trash')}>
                  <Icon name="trash" size={15} />
                  移入回收站
                </button>
              </>
            )}
          </div>
        </div>
      )}
      <div className="list-summary">
        <span>
          {loading
            ? '正在加载照片…'
            : `${hasPhotoFilters(query) ? '筛选结果 · ' : ''}已加载 ${items.length} 张${cursor ? ' · 还有更多' : ''} · ${query.order === 'oldest' ? '最早在前' : '最新在前'}`}
        </span>
        {items.length > 0 && (
          <button
            className="text-button"
            disabled={busy || loading}
            onClick={() =>
              selected.size
                ? setSelected(new Set())
                : setSelected(new Set(items.slice(0, 1000).map((p) => p.id)))
            }
          >
            {selected.size
              ? '取消选择'
              : `选择已加载项目${items.length > 1000 ? '（前 1000 项）' : ''}`}
          </button>
        )}
      </div>
      <p className="selection-keyboard-hint">
        按住 Shift 点击照片或选择按钮可连续区间选择 · 按 / 搜索 · 按 Esc 取消选择
      </p>
      <ErrorBox error={error} retry={timeline.retry} />
      <div ref={timeline.before} className="timeline-edge">
        {previousCursor && timeline.enabled && (
          <button disabled={loading} onClick={() => void timeline.more('previous')}>
            加载前面的照片
          </button>
        )}
      </div>
      {[...groups].map(([label, photos]) => (
        <section className="day-group" key={label}>
          <div className="day-heading">
            <h2>
              {label}
              <span>{photos.length}</span>
            </h2>
            <button
              className="text-button day-select-btn"
              disabled={busy || loading}
              aria-label={`${photos.every((p) => selected.has(p.id)) ? '取消选择' : '选择'}${label}已加载照片`}
              aria-pressed={photos.every((p) => selected.has(p.id))}
              onClick={() => selectDay(photos)}
            >
              {photos.every((p) => selected.has(p.id)) ? '取消当天选择' : '选择当天已加载'}
            </button>
          </div>
          <div className={`photo-grid density-${gridDensity} aspect-${gridAspect}`}>
            {photos.map((p) => (
              <PhotoCard
                key={p.id}
                photo={p}
                selected={selected.has(p.id)}
                select={(shift) => toggle(p.id, shift)}
                open={(shift) => (shift ? toggle(p.id, true) : openPhoto(p))}
                quickFavorite={
                  view !== 'trash' ? () => void favorite([p.id], !p.isFavorite) : undefined
                }
                disabled={busy}
              />
            ))}
          </div>
        </section>
      ))}
      {!loading && !error && !items.length && (
        <Empty
          icon={
            view === 'trash'
              ? 'trash'
              : view === 'favorites'
                ? 'heart'
                : view === 'archive'
                  ? 'archive'
                  : 'photos'
          }
          title={
            hasPhotoFilters(query)
              ? '没有符合条件的照片'
              : location
                ? '此区域还没有照片'
                : view === 'memories'
                  ? '这一天还没有照片'
                  : view === 'trash'
                    ? '回收站是空的'
                    : view === 'favorites'
                      ? '还没有收藏'
                      : view === 'archive'
                        ? '还没有归档照片'
                        : '这里还没有照片'
          }
        >
          {hasPhotoFilters(query)
            ? '请调整文件名、日期或照片类型，或点击“重置”查看全部照片。'
            : location
              ? '照片位置可能已修正、清除或删除；返回地图选择其他区域。'
              : view === 'memories'
                ? '照片可能已更改时间、归档或删除；返回往年今日选择其他年份。'
                : view === 'archive'
                  ? '在照片大图或多选工具栏中点击归档，即可将照片收纳到这里。'
                  : view === 'photos'
                    ? '通过 Immich App 备份后，照片会出现在这里。'
                    : view === 'favorites'
                      ? '在照片预览中点击收藏，留下你喜欢的瞬间。'
                      : view === 'album'
                        ? '点击“添加照片”，从已备份的图库中选择。'
                        : '从图库删除的照片会出现在这里。'}
        </Empty>
      )}
      <div ref={timeline.after} className="timeline-edge" />
      {cursor && !error && (
        <div className="load-more">
          <button disabled={loading} onClick={() => void timeline.more('next')}>
            {loading ? '正在加载…' : '加载更多照片'}
          </button>
        </div>
      )}
      {opened && (
        <Viewer
          photo={opened}
          reportLocation={reportLocation}
          close={closePhoto}
          loading={loading}
          error={error}
          retry={timeline.retry}
          previous={
            !loading &&
            (items.findIndex((p) => p.id === opened.id) > 0 || (timeline.enabled && previousCursor))
              ? () => moveViewer('previous')
              : undefined
          }
          next={
            !loading &&
            (items.findIndex((p) => p.id === opened.id) < items.length - 1 ||
              (timeline.enabled && cursor))
              ? () => moveViewer('next')
              : undefined
          }
          favorite={() => void favorite([opened.id], !opened.isFavorite)}
          remove={() => ask('trash', [opened.id])}
          addAlbum={() => ask('album', [opened.id])}
          edit={() => ask('edit-photo', [opened.id])}
          inAlbum={!!albumId}
          busy={busy}
          moveAlbum={albumId ? () => ask('move-album', [opened.id]) : undefined}
          cover={albumId ? () => void setCover(opened.id) : undefined}
          isCover={album?.albumThumbnailAssetId === opened.id}
          archive={() => void archivePhotos([opened.id], !opened.isArchived)}
          labels={() => ask('labels', [opened.id])}
        />
      )}
      {dialog === 'labels' && <EditPhotoLabels ids={targets} close={close} changed={done} />}
      {dialog === 'edit-photo' && (
        <EditPhotoMetadata
          id={targets[0]!}
          report={reportLocation}
          close={close}
          changed={(text) => {
            setOpened(null);
            changed(text);
          }}
        />
      )}
      {dialog === 'correct-time' && (
        <CorrectPhotoTime
          ids={targets}
          close={close}
          changed={(text) => {
            setOpened(null);
            changed(text);
          }}
        />
      )}
      {(dialog === 'album' || dialog === 'move-album') && (
        <AlbumTransfer
          ids={targets}
          source={albumId || undefined}
          moving={dialog === 'move-album'}
          close={close}
          changed={dialog === 'move-album' ? done : changed}
        />
      )}
      {dialog === 'download' && <Download ids={targets} close={close} />}
      {dialog === 'download-album' && <Download albumId={albumId} close={close} />}
      {dialog === 'share' && <ShareDialog ids={targets} close={close} />}
      {dialog === 'share-album' && albumId && <ShareDialog albumId={albumId} close={close} />}
      {dialog === 'picker' && (
        <Picker
          title="添加照片到相册"
          close={close}
          submit={async (ids) => {
            done(await albumMembers(albumId, ids, 'PUT'));
          }}
        />
      )}
      {dialog === 'edit-album' && album && (
        <FormModal
          title="编辑相册"
          close={close}
          fields={[
            { key: 'albumName', label: '相册名称', value: album.albumName },
            { key: 'description', label: '相册描述', value: album.description, optional: true },
          ]}
          submit={async (values) => {
            await api(`/api/albums/${albumId}`, 'PATCH', values);
            changed('相册已保存');
          }}
        />
      )}
      {['trash', 'purge', 'restore', 'restore-all', 'empty', 'remove-album'].includes(dialog) && (
        <Confirm
          title={
            dialog === 'trash'
              ? '移入回收站？'
              : dialog === 'remove-album'
                ? '移出相册？'
                : dialog.includes('restore')
                  ? '恢复照片？'
                  : '永久删除照片？'
          }
          description={
            dialog === 'trash'
              ? `将 ${targets.length} 张照片移入回收站，之后可以恢复。动态照片按整组处理。`
              : dialog === 'remove-album'
                ? `从此相册移除 ${targets.length} 张照片，图库中的照片会保留。`
                : dialog === 'restore-all'
                  ? '将恢复当前账号回收站中的全部照片，包含尚未加载的项目。'
                  : dialog === 'restore'
                    ? `将恢复所选 ${targets.length} 张照片及仍存在的相册关系。`
                    : dialog === 'empty'
                      ? '将永久删除当前账号回收站中的全部照片，包含尚未加载的项目。照片与配套动态视频均无法恢复。'
                      : `将永久删除所选 ${targets.length} 张照片及配套动态视频，此操作无法撤销。`
          }
          danger={dialog === 'purge' || dialog === 'empty'}
          label={dialog === 'purge' || dialog === 'empty' ? '永久删除' : '确定'}
          close={close}
          done={(result) =>
            done(
              dialog.includes('restore')
                ? '照片已恢复'
                : dialog === 'remove-album'
                  ? String(result)
                  : dialog === 'trash'
                    ? '照片已移入回收站'
                    : '永久删除已提交，后台将继续清理文件',
            )
          }
          action={() =>
            dialog === 'remove-album'
              ? albumMembers(albumId, targets, 'DELETE')
              : dialog === 'restore-all'
                ? api('/api/trash/restore', 'POST', {})
                : dialog === 'restore'
                  ? api('/api/trash/restore/assets', 'POST', { ids: targets })
                  : dialog === 'empty'
                    ? api('/api/trash/empty', 'POST', {})
                    : api('/api/assets', 'DELETE', { ids: targets, force: dialog === 'purge' })
          }
        />
      )}
    </div>
  );
}

export function Albums({
  refresh,
  changed,
  navigate,
}: {
  refresh: number;
  changed: Changed;
  navigate: (path: string) => void;
}) {
  const [items, setItems] = useState<Album[]>([]),
    [error, setError] = useState(''),
    [loading, setLoading] = useState(true),
    [create, setCreate] = useState(false),
    [remove, setRemove] = useState<Album | null>(null);
  const [query, setQuery] = useState(''),
    [pinning, setPinning] = useState(''),
    [order, setOrder] = useState<AlbumOrder>('updated');
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    api<AlbumSnapshot>(`${web}/albums`)
      .then((rows) => {
        if (active) setItems(rows.items);
      })
      .catch((e) => {
        if (active) setError(e.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [refresh]);
  const visible = albumList(items, query, order);
  async function togglePin(album: Album) {
    if (pinning || loading) return;
    setPinning(album.id);
    setError('');
    try {
      const { isPinned } = await api<{ isPinned: boolean }>(`${web}/album-pin`, 'PATCH', {
        albumId: album.id,
        isPinned: !album.isPinned,
      });
      setItems((current) => current.map((a) => (a.id === album.id ? { ...a, isPinned } : a)));
      changed(`“${album.albumName}”${isPinned ? '已置顶' : '已取消置顶'}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPinning('');
    }
  }
  return (
    <>
      <div className="page-heading">
        <div>
          <p className="eyebrow">PERSONAL ALBUMS</p>
          <h1>相册</h1>
          <p className="muted">给回忆一个名字，让故事好好珍藏。</p>
        </div>
        <button className="primary" onClick={() => setCreate(true)}>
          <Icon name="plus" />
          新建相册
        </button>
      </div>
      <ErrorBox error={error} retry={() => changed('正在重新加载相册')} />
      <div className="album-filters" role="search" aria-label="查找相册">
        <label className="field">
          相册名称或描述
          <input
            type="search"
            value={query}
            maxLength={100}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="查找相册"
          />
        </label>
        <label className="field">
          相册排序
          <select value={order} onChange={(event) => setOrder(event.target.value as AlbumOrder)}>
            <option value="updated">最近更新</option>
            <option value="created">最近创建</option>
            <option value="name">名称顺序</option>
            <option value="count">照片最多</option>
          </select>
        </label>
        <button
          onClick={() => {
            setQuery('');
            setOrder('updated');
          }}
        >
          重置
        </button>
      </div>
      {!loading && (
        <p className="list-summary" role="status">
          显示 {visible.length} / {items.length} 本相册
        </p>
      )}
      {loading && <p className="muted">正在加载相册…</p>}
      <div className="album-grid">
        {visible.map((a) => (
          <article className="album-card" key={a.id}>
            <CoverLink
              navigate={navigate}
              className="album-cover"
              label={`打开相册 ${a.albumName}`}
              href={`/albums/${a.id}`}
            >
              {a.albumThumbnailAssetId ? (
                <Preview id={a.albumThumbnailAssetId} name={a.albumName} />
              ) : (
                <Icon name="album" size={42} />
              )}
            </CoverLink>
            <div className="album-meta">
              <AppLink navigate={navigate} className="button album-open" href={`/albums/${a.id}`}>
                <strong>{a.albumName}</strong>
                <span>{a.assetCount} 张照片</span>
              </AppLink>
              <button
                className="icon-button"
                aria-label={`删除相册 ${a.albumName}`}
                onClick={() => setRemove(a)}
              >
                <Icon name="trash" size={17} />
              </button>
            </div>
            <button
              type="button"
              className="icon-button album-pin"
              aria-label={`置顶相册 ${a.albumName}`}
              aria-pressed={!!a.isPinned}
              aria-busy={pinning === a.id}
              title={a.isPinned ? '取消置顶' : '置顶相册'}
              disabled={loading || !!pinning}
              onClick={() => void togglePin(a)}
            >
              <Icon name="pin" size={18} />
            </button>
          </article>
        ))}
      </div>
      {!loading && !error && items.length > 0 && visible.length === 0 && (
        <Empty icon="album" title="没有匹配的相册">
          请调整名称或描述搜索，或重置筛选。
        </Empty>
      )}
      {!loading && !error && !items.length && (
        <Empty icon="album" title="创建第一本相册">
          旅行、家人，或平凡又特别的一天。
        </Empty>
      )}
      {create && (
        <FormModal
          title="新建相册"
          close={() => setCreate(false)}
          fields={[
            { key: 'albumName', label: '相册名称' },
            { key: 'description', label: '相册描述', optional: true },
          ]}
          label="创建相册"
          submit={async (values) => {
            const a = await api<Album>('/api/albums', 'POST', values);
            changed('相册已创建');
            navigate(`/albums/${a.id}`);
          }}
        />
      )}
      {remove && (
        <Confirm
          title="删除相册？"
          description={`删除“${remove.albumName}”后，相册中的照片仍保留在图库中。`}
          action={() => api(`/api/albums/${remove.id}`, 'DELETE')}
          close={() => setRemove(null)}
          done={() => changed('相册已删除，照片仍保留')}
          label="删除相册"
          danger
        />
      )}
    </>
  );
}
