// Core-only hosts must still be able to load the plugin and report missing resources.
// Never fall back to forwarding the unreviewed text.
const review = await import('../../dshqqbot/.qqbot-extensions/lib/final-copy.mjs')
  .catch(() => null);

function unavailable(_text,ctx={}) {
  ctx.logger?.warn?.('[review] REVIEW_UNAVAILABLE: 缺少或无法加载审查扩展，已阻止原文发送');
  return {text:'……',rules:[],blocked:true,degraded:true,changed:true};
}

class UnavailableStream {
  constructor(ctx,emit){this.ctx=ctx;this.emit=emit;this.final=''}
  append(){return []}
  finish(){
    if(!this.final){
      this.final=unavailable('',this.ctx).text;
      this.emit?.(this.final);
    }
    return {text:this.final,rules:[],degraded:true};
  }
}
export const reviewFinalCopy=review?.reviewFinalCopy ?? unavailable;
export const StreamingReviewBuffer=review?.StreamingReviewBuffer ?? UnavailableStream;
