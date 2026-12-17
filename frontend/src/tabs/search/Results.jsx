import {useTabSelector} from '../TabHost.jsx';
import {VirtualList} from '../../components/VirtualList.jsx';
import {SearchMix} from './SearchMix.jsx';
import {useEffect,useRef,useMemo} from 'react';
import {CoverImg,SectionHeader,Spinner,TrackRow} from '../../components.jsx';
import {Icon} from '../../Icons.jsx';
import {usePlayerStore} from '../../store/playerStore.js';
import {useLibraryStore} from '../../store/libraryStore.js';
import {classifyChipParams,normalizeMusicChips} from '../../../../shared/musicSearchFilter.js';
import {FEATURED_TITLE,visibleChips,useFeaturedPlaylists} from './featuredPlaylists.js';
import {
  artistInitials,
  cleanEntitySubtitle,
  entityTypeLabel,
  flattenMusicalBlocks,
  organizeAllView,
  resolveActiveFilterKind,
} from './organizeResults.js';

function ArtistFallback({name, size = 'md'}) {
  const initials = artistInitials(name);
  const iconSz = size === 'lg' ? 36 : size === 'sm' ? 18 : 26;
  return (
    <span className={`vm-artist-fallback vm-artist-fallback-${size}`} aria-hidden="true">
      {initials || <Icon.User c="var(--txt-1)" sz={iconSz} />}
    </span>
  );
}

function Artwork({item, hero = false, card = false}) {
  const isArtist = item.type === 'artist';
  const size = hero ? 512 : card ? 384 : 240;
  const radius = isArtist ? 999 : hero ? 14 : card ? 16 : 10;
  const fallbackSize = hero ? 'lg' : card ? 'md' : 'sm';
  return (
    <div className={`vm-art vm-art-${item.type}${card ? ' vm-art-card' : ''}`}>
      <CoverImg
        src={item.cover || ''}
        radius={radius}
        alt=""
        size={size}
        eager={hero}
        priority={hero ? 'high' : 'low'}
        fallback={isArtist ? <ArtistFallback name={item.title} size={fallbackSize} /> : null}
        style={{width:'100%',height:'100%'}}
      />
      {item.playlistId && (
        <span className="vm-art-badge" aria-hidden="true">
          <Icon.List c="#fff" sz={12} />
        </span>
      )}
    </div>
  );
}

function More({search, autoLoad = true}) {
  const {moreLoading,moreError,loadMore} = search;
  const ref = useRef(null);
  useEffect(()=>{
    if (!autoLoad || !ref.current || moreError || moreLoading || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries=>{
      if (entries.some(e=>e.isIntersecting)) loadMore();
    },{rootMargin:'300px'});
    observer.observe(ref.current);
    return ()=>observer.disconnect();
  },[autoLoad,loadMore,moreError,moreLoading]);
  return (
    <footer ref={ref} className="vm-more">
      {moreError && <p role="alert">{moreError}</p>}
      <button type="button" disabled={moreLoading} onClick={loadMore}>
        {moreLoading ? 'Cargando…' : 'Cargar más'}
      </button>
    </footer>
  );
}

function ArtistCard({item, onClick}) {
  const subtitle = cleanEntitySubtitle(item);
  return (
    <button type="button" className="vm-artist-card card-hover" onClick={onClick}>
      <Artwork item={item} card />
      <strong className="vm-card-title">{item.title}</strong>
      {subtitle && <small className="vm-card-sub">{subtitle}</small>}
    </button>
  );
}

function ArtistFeaturedRow({item, onClick}) {
  const subtitle = cleanEntitySubtitle(item);
  return (
    <button type="button" className="vm-artist-featured card-hover" onClick={onClick}>
      <Artwork item={item} />
      <span className="vm-artist-featured-meta">
        <strong>{item.title}</strong>
        <small>{subtitle || 'Artista'}</small>
      </span>
      <span className="vm-chevron" aria-hidden="true">›</span>
    </button>
  );
}

function VisualCard({item, onClick}) {
  const subtitle = cleanEntitySubtitle(item);
  return (
    <button type="button" className="vm-media-card card-hover" onClick={onClick}>
      <Artwork item={item} card />
      <strong className="vm-card-title">{item.title}</strong>
      {subtitle && <small className="vm-card-sub">{subtitle}</small>}
    </button>
  );
}

export function Results({T,data,search,offline,choose,heroPlay,toggleFav,send,goPlaylist,goMix,
  addToTarget,onMenu,selecting,selection,toggleSelect,startSelection,addToQueue,removeFromQueue}) {
  const favs = useTabSelector(useLibraryStore, s=>s.favs);
  const favSet = useMemo(()=>new Set(favs),[favs]);
  const track = useTabSelector(usePlayerStore, s=>s.track);
  const playing = useTabSelector(usePlayerStore, s=>s.playing);
  const downloaded = useTabSelector(usePlayerStore, s=>s.downloaded);
  const downloading = useTabSelector(usePlayerStore, s=>s.downloading);
  const {params,submittedQuery,submit,loading,loadedMore} = search;
  const correction = data.correction;

  const chips = useMemo(() => visibleChips(normalizeMusicChips(data.chips)), [data.chips]);
  const activeKind = useMemo(
    () => (offline ? 'offline' : resolveActiveFilterKind(params, chips, data.blocks)),
    [offline, params, chips, data.blocks],
  );
  const organized = useMemo(
    () => (!offline && activeKind === 'all' ? organizeAllView(data, {expanded: loadedMore}) : null),
    [offline, activeKind, data, loadedMore],
  );
  const filteredItems = useMemo(
    () => (!offline && activeKind !== 'all' ? flattenMusicalBlocks(data.blocks) : []),
    [offline, activeKind, data.blocks],
  );

  const openSection = (link) => {
    if (!link) return;
    if (link.params) filter(link.params);
    else if (link.browseId) goPlaylist({playlistId:link.browseId.replace(/^VL/,''),title:link.title});
  };

  const renderTrack = (item, key) => (
    <div key={item.id || key} className="vm-recording">
      <TrackRow
        track={item}
        active={item.id === track?.id}
        playing={playing}
        T={T}
        onClick={() => choose(item)}
        onSwipeRemove={removeFromQueue}
        onFav={toggleFav}
        faved={favSet.has(item.id)}
        onAdd={addToTarget}
        onMenu={onMenu}
        downloaded={downloaded.has(item.id)}
        downloading={downloading.has(item.id)}
        selecting={selecting}
        selected={selection?.has(item.id)}
        onSelect={toggleSelect}
        onSwipeQueue={addToQueue}
      />
    </div>
  );

  const renderEntityRow = (item, key) => (
    <button key={item.artistId || item.albumId || item.playlistId || key} type="button" className="vm-entity" onClick={() => choose(item)}>
      <Artwork item={item} />
      <span>
        {item.title}
        <small>{cleanEntitySubtitle(item, {stripKind:false}) || entityTypeLabel(item.type)}</small>
      </span>
      <span aria-hidden="true">›</span>
    </button>
  );

  const renderRow = (item, index) => (
    item.id ? renderTrack(item, index) : renderEntityRow(item, index)
  );

  const renderCard = (item, index) => {
    if (activeKind === 'artists' && item.type === 'artist') {
      return <ArtistCard key={item.artistId || `artist-${index}`} item={item} onClick={() => choose(item)} />;
    }
    if ((activeKind === 'albums' && item.type === 'album') ||
        (activeKind === 'playlists' && item.type === 'playlist')) {
      return <VisualCard key={item.albumId || item.playlistId || `${item.type}-${index}`} item={item} onClick={() => choose(item)} />;
    }
    return renderRow(item, index);
  };

  const hasExactChipParam = Boolean(params) && chips.some(
    chip => chip.params === params || Boolean(chip.variants?.some(v => v.params === params)),
  );
  const rawParamKind = params ? classifyChipParams(params) : null;
  const paramKind = rawParamKind === 'featured_playlists' || rawParamKind === 'community_playlists'
    ? 'playlists'
    : rawParamKind;
  const isChipActive = (chip) => {
    if (!params) return false;
    if (hasExactChipParam) {
      return chip.params === params || Boolean(chip.variants?.some(v => v.params === params));
    }
    if (paramKind && chips.some(c => c.kind === paramKind)) {
      return chip.kind === paramKind;
    }
    return Boolean(chip.selected);
  };

  const playlistsChip = chips.find(c => c.kind === 'playlists');
  const candidates = useMemo(() => organized?.playlists ||
    (activeKind === 'playlists' ? filteredItems : []), [organized,activeKind,filteredItems]);
  const top = organized?.top;
  const hits = useMemo(() => data.rankedArtistId
    ? flattenMusicalBlocks(data.blocks).filter(t => t.id && t.artistId === data.rankedArtistId)
    : [], [data]);
  const recordingId = !top?.promoted && top?.entity.type === 'song' ? top.entity.id : null;
  const {playlists,pending} = useFeaturedPlaylists(candidates, submittedQuery, data.preview, recordingId);
  const filter = value => {
    if (value === params && !search.error) return;
    const preview = activeKind === 'all' && value === playlistsChip?.params ? playlists : undefined;
    submit(submittedQuery, value, preview);
  };
  const offlineHasSongs = offline && data.blocks.some(item => item.id);
  const firstSong = filteredItems.find(item => item.id);
  const filteredActions = !offline && !selecting && firstSong && (
    <div className="vm-section-actions">
      <button type="button" className="vm-action-link" title={`Radio de ${firstSong.title}`}
        onClick={() => heroPlay({entity:firstSong}, 'radio')}>Radio</button>
      {startSelection && (
        <button type="button" className="vm-action-link" onClick={() => startSelection()}>Seleccionar</button>
      )}
    </div>
  );
  const hasAllContent = Boolean(
    organized && (organized.top || organized.artists.length || organized.songs.length || organized.albums.length || playlists.length),
  );
  const canAutoLoadMore = !search.emptyMore && !(activeKind === 'playlists' && (pending || !playlists.length));

  return <>
    {!offline && !!chips.length && (
      <nav className="vm-chips" aria-label="Filtros de búsqueda">
        <button type="button" aria-pressed={!params} onClick={() => filter('')}>Todo</button>
        {chips.map(chip => (
          <button
            key={chip.kind}
            type="button"
            aria-pressed={isChipActive(chip)}
            onClick={() => filter(chip.params || params)}
          >
            {chip.label}
          </button>
        ))}
      </nav>
    )}

    {correction && (
      <p className="vm-correction">
        {correction.automatic ? 'Mostrando resultados de ' : 'Quizá quisiste decir '}
        <button type="button" onClick={() => send(correction.corrected)}>{correction.corrected}</button>
        {correction.automatic && correction.original && (
          <> · <button type="button" onClick={() => send(correction.original, correction.params)}>Buscar «{correction.original}»</button></>
        )}
      </p>
    )}

    {loading && !offline && (
      <div role="status" className="vm-loading">
        <Spinner c={T.accent} sz={19} /> Buscando…
      </div>
    )}

    {offline ? (
      <section className="vm-section" aria-label="Resultados sin conexión">
        {offlineHasSongs && (
          <SectionHeader
            label="En tu biblioteca"
            accent={T.accent}
            action={!selecting && startSelection && (
              <button type="button" className="vm-action-link" onClick={() => startSelection()}>Seleccionar</button>
            )}
          />
        )}
        <VirtualList items={data.blocks}>{renderRow}</VirtualList>
      </section>
    ) : activeKind === 'all' && organized ? (
      <div className="vm-all-sections">
        {organized.top && (() => {
          const item = organized.top.entity;
          const isSongHero = Boolean(item.id);
          const heroTracks = organized.top.items || [];
          const selection = hits.length ? {...organized.top,items:hits} : organized.top;
          const heroTrackSongs = heroTracks.filter(t => t.id);
          const showHeroSelect = !organized.songs.length && heroTrackSongs.length > 0 && !selecting && startSelection;
          return (
            <section className="vm-top" aria-label="Resultado principal">
              <button type="button" className="vm-top-main" onClick={() => choose(item)}>
                <Artwork item={item} hero />
                <span className="vm-top-meta">
                  <small className="vm-top-eyebrow">{entityTypeLabel(item.type)}</small>
                  <strong>{item.title}</strong>
                  <small className="vm-top-sub">{cleanEntitySubtitle(item) || entityTypeLabel(item.type)}</small>
                </span>
              </button>
              <div className="vm-actions">
                <button type="button" className="vm-btn-primary btn-tap" onClick={() => heroPlay(selection)}>
                  <Icon.Play c="var(--find-accent-ink)" sz={15} /> Reproducir
                </button>
                <button type="button" className="vm-btn-secondary btn-tap" onClick={() => heroPlay(organized.top, 'radio')}>
                  Radio
                </button>
                {!isSongHero && (
                  <button type="button" className="vm-btn-secondary btn-tap" onClick={() => heroPlay(selection, 'shuffle')}>
                    Aleatorio
                  </button>
                )}
                {isSongHero && (
                  <div className="vm-hero-quick">
                    {addToTarget && (
                      <button type="button" aria-label="Añadir a playlist" className="vm-icon-btn press" onClick={() => addToTarget(item.id)}>
                        <Icon.Plus c="var(--txt-1)" sz={17} />
                      </button>
                    )}
                    <button
                      type="button"
                      aria-label={favSet.has(item.id) ? 'Quitar de Me gusta' : 'Añadir a Me gusta'}
                      className="vm-icon-btn press"
                      onClick={() => toggleFav(item.id)}
                    >
                      <Icon.Heart c={favSet.has(item.id) ? T.accent : 'var(--txt-1)'} filled={favSet.has(item.id)} sz={17} />
                    </button>
                    {onMenu && (
                      <button type="button" aria-label="Más opciones" className="vm-icon-btn press" onClick={() => onMenu(item.id)}>
                        <Icon.Dots c="var(--txt-1)" sz={17} />
                      </button>
                    )}
                  </div>
                )}
              </div>
              {goMix && !selecting && (
                <SearchMix key={submittedQuery} query={submittedQuery} top={top} hits={hits}
                  songs={organized.songs} goMix={goMix} />
              )}
              {heroTracks.length > 0 && (
                <div className="vm-top-items">
                  {showHeroSelect && (
                    <div className="vm-top-items-head">
                      <span>Destacadas</span>
                      <button type="button" className="vm-action-link" onClick={() => startSelection()}>Seleccionar</button>
                    </div>
                  )}
                  {heroTracks.map((sub, idx) => (sub.id ? renderTrack(sub, idx) : renderEntityRow(sub, idx)))}
                </div>
              )}
            </section>
          );
        })()}

        {organized.artists.length > 0 && (
          <section className="vm-section vm-section-artists" aria-label="Artistas" data-section="artists">
            <SectionHeader
              label="Artistas"
              accent={T.accent}
              action={organized.sectionLinks.artists && (
                <button type="button" className="vm-action-link" onClick={() => openSection(organized.sectionLinks.artists)}>
                  Ver todo
                </button>
              )}
            />
            {organized.artists.length === 1 ? (
              <ArtistFeaturedRow item={organized.artists[0]} onClick={() => choose(organized.artists[0])} />
            ) : (
              <div className="vm-artist-rail">
                {organized.artists.map((artist, idx) => (
                  <ArtistCard key={artist.artistId || `artist-${idx}`} item={artist} onClick={() => choose(artist)} />
                ))}
              </div>
            )}
          </section>
        )}

        {organized.songs.length > 0 && (
          <section className="vm-section vm-section-songs" aria-label="Canciones" data-section="songs">
            <SectionHeader
              label={hits.length ? 'Populares' : 'Canciones'}
              accent={T.accent}
              action={
                <div className="vm-section-actions">
                  {!selecting && startSelection && (
                    <button type="button" className="vm-action-link" onClick={() => startSelection()}>
                      Seleccionar
                    </button>
                  )}
                  {organized.sectionLinks.songs && (
                    <button type="button" className="vm-action-link" onClick={() => openSection(organized.sectionLinks.songs)}>
                      Ver todo
                    </button>
                  )}
                </div>
              }
            />
            <div className="vm-song-list">
              {organized.songs.map((song, idx) => renderTrack(song, idx))}
            </div>
          </section>
        )}

        {organized.albums.length > 0 && (
          <section className="vm-section vm-section-albums" aria-label="Álbumes" data-section="albums">
            <SectionHeader
              label="Álbumes"
              accent={T.accent}
              action={organized.sectionLinks.albums && (
                <button type="button" className="vm-action-link" onClick={() => openSection(organized.sectionLinks.albums)}>
                  Ver todo
                </button>
              )}
            />
            <div className="vm-card-rail">
              {organized.albums.map((album, idx) => (
                <VisualCard key={album.albumId || `album-${idx}`} item={album} onClick={() => choose(album)} />
              ))}
            </div>
          </section>
        )}

        {playlists.length > 0 && (
          <section className="vm-section vm-section-playlists" aria-label={FEATURED_TITLE} data-section="playlists">
            <SectionHeader
              label={FEATURED_TITLE}
              accent={T.accent}
              action={playlistsChip && (
                <button type="button" className="vm-action-link" onClick={() => filter(playlistsChip.params)}>
                  Ver todo
                </button>
              )}
            />
            <div className="vm-card-rail">
              {playlists.map((pl, idx) => (
                <VisualCard key={pl.playlistId || `playlist-${idx}`} item={pl} onClick={() => choose(pl)} />
              ))}
            </div>
          </section>
        )}

        {!loading && !search.error && data.blocks.length > 0 && !hasAllContent && (
          <p role="status">
            {pending ? 'Comprobando canciones…' : `Sin resultados para «${submittedQuery}».`}
          </p>
        )}
      </div>
    ) : !loading && filteredItems.length > 0 ? (
      <section className={`vm-section vm-filtered vm-filtered-${activeKind}`} aria-label={
        activeKind === 'artists' ? 'Artistas'
          : activeKind === 'songs' ? 'Canciones'
          : activeKind === 'albums' ? 'Álbumes'
          : activeKind === 'playlists' ? FEATURED_TITLE
          : 'Resultados'
      }>
        {activeKind === 'songs' && (
          <>
            <SectionHeader
              label="Canciones"
              accent={T.accent}
              action={filteredActions}
            />
            <div className="vm-song-list">
              <VirtualList items={filteredItems}>{renderRow}</VirtualList>
            </div>
          </>
        )}

        {activeKind === 'artists' && (
          <>
            <SectionHeader label="Artistas" accent={T.accent} />
            <div className="vm-artist-grid">
              {filteredItems.map(renderCard)}
            </div>
          </>
        )}

        {activeKind === 'albums' && (
          <>
            <SectionHeader label="Álbumes" accent={T.accent} />
            <div className="vm-card-grid">
              {filteredItems.map(renderCard)}
            </div>
          </>
        )}

        {activeKind === 'playlists' && (
          <>
            <SectionHeader label={FEATURED_TITLE} accent={T.accent} />
            {!playlists.length && <p role="status">{pending ? 'Comprobando canciones…'
              : 'No encontramos listas destacadas relacionadas con esta búsqueda.'}</p>}
            <div className="vm-card-grid">
              {playlists.map(renderCard)}
              {filteredItems.filter(item => item.type !== 'playlist').map(renderRow)}
            </div>
          </>
        )}

        {activeKind === 'mixed' && (
          <>
            {firstSong && (
              <SectionHeader
                label="Resultados"
                accent={T.accent}
                action={filteredActions}
              />
            )}
            <VirtualList items={filteredItems}>{renderRow}</VirtualList>
          </>
        )}
      </section>
    ) : null}

    {!offline && data.continuation && <More search={search} autoLoad={canAutoLoadMore} />}
  </>;
}
