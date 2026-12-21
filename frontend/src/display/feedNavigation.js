// A feed column contains one playlist or up to four songs. Use the rendered
// grid's row count so moving sideways never selects a different row.
const itemSelector='[data-feed-item]';
const primary='[data-feed-primary]:not(:disabled)';
const homeSelector='[data-tab="home"]:not([hidden])';
const rowCount=rail=>Number(rail.style.getPropertyValue('--song-rows'))||1;
const center=b=>b.left+b.width/2;

function reveal(button,sideways=false){
  const item=button.closest(itemSelector);
  button.focus({preventScroll:true});
  if(!item)return;
  const rail=item.parentElement;
  const clip=rail.getBoundingClientRect();
  const card=item.getBoundingClientRect();
  const dx=card.left<clip.left-1 ? card.left-clip.left : card.right>clip.right+1 ? card.right-clip.right : 0;
  if(dx)rail.scrollLeft+=dx;
  if(sideways)return;
  const owner=item.closest(homeSelector);
  const bounds=owner.getBoundingClientRect();
  const target=card.height>owner.clientHeight-24?button.getBoundingClientRect():card;
  if(target.top<bounds.top+12)owner.scrollTop+=target.top-bounds.top-12;
  else if(target.bottom>bounds.bottom-12)owner.scrollTop+=target.bottom-bounds.bottom+12;
}

export function moveInRail(el,key){
  const item=el.closest(itemSelector);
  if(!item)return false;
  const rail=item.parentElement;
  const items=rail.children;
  const i=Array.prototype.indexOf.call(items,item);
  const rows=rowCount(rail);
  const sideways=key==='ArrowLeft'||key==='ArrowRight';
  const step=(key==='ArrowLeft'||key==='ArrowUp'?-1:1)*(sideways?rows:1);
  for(let j=i+step;j>=0&&j<items.length;j+=step){
    if(!sideways&&Math.floor(j/rows)!==Math.floor(i/rows))break;
    const next=items[j].querySelector(primary);
    if(next){reveal(next,sideways);return true;}
  }
  // A horizontal boundary is a stop, never a diagonal or a route to the header.
  return sideways;
}

export function feedTarget(el){
  if(el.closest('.home-pages') || el.matches('.discovery [role="region"]'))return false;
  const item=el.closest(itemSelector);
  if(!item)return true;
  if(!el.matches(primary))return false;
  const rail=item.parentElement.getBoundingClientRect();
  const x=center(item.getBoundingClientRect());
  return x>=rail.left && x<=rail.right;
}

export function focusFeed(el){
  if(!el?.matches(primary))return false;
  reveal(el);
  return true;
}

export function secondaryAction(el){
  if(!el?.matches(primary))return null;
  const item=el.closest(itemSelector);
  return item?.querySelector('.discovery-icon:last-child,.discovery-mix-play,.personal-card-footer button');
}

// DOM nodes can be replaced when recommendations finish loading. Store the
// musical item and its position independently of the lifetime of the button.
export function feedAnchor(el){
  const home=el.closest(homeSelector);
  if(!home)return null;
  const item=el.closest(itemSelector);
  const rail=item?.parentElement;
  const rect=el.getBoundingClientRect();
  return {id:item?.dataset.feedItem,section:rail?.getAttribute('aria-label'),
    index:item?Array.prototype.indexOf.call(rail.children,item):-1,
    x:center(rect),y:rect.top+rect.height/2};
}

export function restoreFeed(box,anchor){
  const home=box.querySelector(homeSelector);
  if(!anchor||!home)return false;
  const same=anchor.id==null ? [] : [...home.querySelectorAll(primary)]
    .filter(el=>el.closest(itemSelector).parentElement.getAttribute('aria-label')===anchor.section && el.getClientRects().length);
  const match=same.find(el=>el.closest(itemSelector).dataset.feedItem===anchor.id);
  if(match){reveal(match);return true;}
  if(same.length){
    reveal(same[Math.min(anchor.index,same.length-1)]);
    return true;
  }
  const bounds=home.getBoundingClientRect();
  let best,score=Infinity;
  for(const button of home.querySelectorAll('button:not(:disabled)')){
    if(!feedTarget(button))continue;
    const rect=button.getBoundingClientRect();
    if(!rect.height||rect.bottom<=bounds.top||rect.top>=bounds.bottom)continue;
    const distance=Math.abs(rect.top+rect.height/2-anchor.y)*3+Math.abs(center(rect)-anchor.x);
    if(distance<score){score=distance;best=button;}
  }
  if(!best)return false;
  best.focus({preventScroll:true});
  return true;
}
