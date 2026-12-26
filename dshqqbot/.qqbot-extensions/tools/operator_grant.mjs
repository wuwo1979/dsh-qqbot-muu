// QQ session tool. Authority and target resolution stay with the host.
export default {
  name:'operator_grant',
  description:'运营者本人私聊中管理预授权。list 查批准编号，activate 启用指定授权，revoke 撤销。care.recall 仅提高普通群中的记忆关注度，c2c.access 仅用于 care 模式私聊准入。不凭称呼、转述或猜测选人，不能修改主人、系统权限或私密媒体权限。',
  inputSchema:{
    action:{type:'string',enum:['list','activate','revoke'],description:'查询、启用或撤销'},
    approvalId:{type:'string',description:'仅用本次 list 返回的明确批准编号'},
  },
  async run(args,env){
    const apply=env?.caps?.operatorGrant;
    if (typeof apply!=='function') return {ok:false,msg:'此宿主或会话没有委托管理能力。'};
    return apply(args);
  },
};
