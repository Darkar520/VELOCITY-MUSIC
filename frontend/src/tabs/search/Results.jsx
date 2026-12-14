import {useTabSelector} from '../TabHost.jsx';
import {VirtualList} from '../../components/VirtualList.jsx';
import {useEffect,useRef,useMemo} from 'react';
import {CoverImg,Spinner,TrackRow} from '../../components.jsx';
import {usePlayerStore} from '../../store/playerStore.js';
import {useLibraryStore} from '../../store/libraryStore.js';

const labels = {artist:'Artista',song:'Canción',video:'Vídeo',album:'Álbum',playlist:'Lista de reproducción',profile:'Perfil',episode:'Episodio',podcast:'Pódcast'};
function Artwork({item,hero=false}) {
  return <div className={'vm-art vm-art-'+item.type}>
    <CoverImg src={item.cover} radius={['artist','profile'].includes(item.type) ? 999 : 9}
      alt="" size={hero?512:240} style={{width:'100%',height:'100%'}}/>
    {item.playlistId && <span aria-hidden="true">☰</span>}
  </div>;
}
function More({search}) {
  const {moreLoading,moreError,loadMore} = search;
  const ref = useRef(null);
  useEffect(()=>{
    if (!ref.current || moreError || moreLoading || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries=>{
      if (entries.some(e=>e.isIntersecting)) loadMore();
    },{rootMargin:'300px'});
    observer.observe(ref.current);
    return ()=>observer.disconnect();
  },[loadMore,moreError,moreLoading]);
  return <footer ref={ref}>
    {moreError && <p role="alert">{moreError}</p>}
    <button disabled={moreLoading} onClick={loadMore}>{moreLoading?'Cargando…':'Cargar más'}</button>
  </footer>;
}

export function Results({T,data,search,offline,choose,heroPlay,toggleFav,send,goPlaylist,
  addToTarget,onMenu,selecting,selection,toggleSelect,startSelection,addToQueue,removeFromQueue}) {
  const favs = useTabSelector(useLibraryStore, s=>s.favs);
  const favSet = useMemo(()=>new Set(favs),[favs]);
  const track = useTabSelector(usePlayerStore, s=>s.track);
  const playing = useTabSelector(usePlayerStore, s=>s.playing);
  const downloaded = useTabSelector(usePlayerStore, s=>s.downloaded);
  const downloading = useTabSelector(usePlayerStore, s=>s.downloading);
  const {params,submittedQuery,submit,loading} = search;
  const correction = data.correction;
  const filter = value=>submit(submittedQuery,value);
  const row = (item,index) => item.id ?
    <div key={index} className={'vm-recording vm-'+item.type}>
      {item.type !== 'song' && <span>{labels[item.type]}</span>}
      <TrackRow track={item} active={item.id===track?.id} playing={playing} T={T} onClick={()=>choose(item)}
        onSwipeRemove={removeFromQueue} onFav={toggleFav} faved={favSet.has(item.id)} onAdd={addToTarget}
        onMenu={onMenu} downloaded={downloaded.has(item.id)} downloading={downloading.has(item.id)}
        selecting={selecting} selected={selection?.has(item.id)} onSelect={toggleSelect} onSwipeQueue={addToQueue} />
    </div> :
    <button key={index} className="vm-entity" onClick={()=>choose(item)}>
      <Artwork item={item}/><span>{item.title}<small>{item.subtitle || labels[item.type]}</small></span>
      <span aria-hidden="true">›</span>
    </button>;
  return <>
    {!!data.chips.length && <nav className="vm-chips" aria-label="Filtros de búsqueda">
      <button aria-pressed={!params} onClick={()=>filter('')}>Todo</button>
      {data.chips.map(chip=><button key={chip.label} aria-pressed={!!params && (chip.params===params || chip.selected)}
        onClick={()=>filter(chip.params || params)}>{chip.label}</button>)}
    </nav>}
    {correction && <p className="vm-correction">
      {correction.automatic?'Mostrando resultados de ':'Quizá quisiste decir '}
      <button onClick={()=>send(correction.corrected)}>{correction.corrected}</button>
      {correction.automatic && correction.original && <> · <button onClick={()=>send(correction.original,correction.params)}>Buscar «{correction.original}»</button></>}
    </p>}
    {loading && !offline && <div role="status" className="vm-loading"><Spinner c={T.accent} sz={19}/> Buscando…</div>}
    {!selecting && startSelection && data.blocks.some(item=>item.id) && <button className="vm-select" onClick={()=>startSelection()}>Seleccionar</button>}
    {offline ? <VirtualList items={data.blocks}>{row}</VirtualList> : data.blocks.map((block,index)=>{
      if (block.type==='top') {
        const item=block.entity;
        return <section key={index} className="vm-top" aria-label="Resultado principal">
          <button className="vm-top-main" onClick={()=>choose(item)}>
            <Artwork item={item} hero/>
            <span><small>Resultado principal</small><strong>{item.title}</strong><small>{item.subtitle || labels[item.type]}</small></span>
          </button>
          <div className="vm-actions">
            <button onClick={()=>heroPlay(block,false)}><span aria-hidden="true">▶ </span>Reproducir</button>
            <button onClick={()=>heroPlay(block,true)}>{item.id?'Radio':'Aleatorio'}</button>
          </div>
          {block.items.map(row)}
        </section>;
      }
      if (block.type==='shelf') return <section key={index} className="vm-shelf">
        <header><h2>{block.title}</h2>
          {(block.params || block.browseId) && <button onClick={()=>block.params ? filter(block.params)
            : goPlaylist({playlistId:block.browseId.replace(/^VL/,''),title:block.title})}>Ver todo</button>}
        </header>
        {block.items.map(row)}
      </section>;
      return row(block,index);
    })}
    {data.continuation && <More search={search}/>}
  </>;
}
