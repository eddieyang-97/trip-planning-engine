import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {test} from 'node:test';
import {generateKeyPair,SignJWT} from 'jose';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {createApp} from '../src/app.js';
import {bearer,hostedAuthentication} from '../src/auth.js';
import {Core,type ToolName} from '../src/core.js';
import {embedded,migrate} from '../src/database.js';
import type {Permission} from '../src/domain.js';
import {itineraryRoutes} from '../src/itinerary-web.js';
import type {RepaymentLedger} from '../src/trip-expenses.js';

test('authenticated MCP discovers and manages the shared expense ledger with verified, retry-safe repayments',async()=>{
  const db=await embedded(),http=createServer(),clients:Client[]=[];
  const core=new Core(db,false),owner=randomUUID(),editor=randomUUID(),viewer=randomUUID();
  const paidOn='2027-01-15',issuer='https://fixture-auth.example';
  const trip={name:'Fictional nine-person ski trip',destination:'Fixture mountain',startDate:paidOn,endDate:'2027-01-18',adults:9};
  const web=(name:ToolName,args:Record<string,unknown>,user=owner)=>
    core.callFromWeb(name,{idempotencyKey:randomUUID(),...args},user);
  const invoke=(client:Client,name:string,args:Record<string,unknown>)=>client.callTool({name,arguments:args});
  const call=async(client:Client,name:string,args:Record<string,unknown>)=>{
    const result=await invoke(client,name,args);
    assert.equal(!!result.isError,false,`${name} ${JSON.stringify(result.structuredContent)}`);
    assert.ok(result.structuredContent);
    return result.structuredContent as Record<string,any>;
  };
  const reject=async(client:Client,name:string,args:Record<string,unknown>,code:string)=>{
    const result=await invoke(client,name,args);
    assert.equal(result.isError,true,name);
    assert.equal((result.structuredContent as {code?:string})?.code,code,name);
  };
  try{
    await migrate(db);
    await new Promise<void>(resolve=>http.listen(0,'127.0.0.1',resolve));
    const address=http.address();assert.ok(address&&typeof address!=='string');
    const origin=`http://127.0.0.1:${address.port}`,endpoint=`${origin}/mcp`;
    const {privateKey,publicKey}=await generateKeyPair('ES256'),directToken=randomUUID();
    const directAuth=async(header?:string)=>{
      if(bearer(header)!==directToken)throw Error('Direct sign-in required');
      return {userId:owner};
    };
    http.on('request',createApp({core,publicOrigin:origin,issuer,authenticate:hostedAuthentication(issuer,endpoint,async()=>publicKey),
      itinerary:itineraryRoutes({core,origin,authenticate:directAuth})}));
    const connect=async(userId:string,permissions:Permission[],send?:typeof fetch)=>{
      const clientId=randomUUID(),grantVersion=randomUUID();
      await db.query('insert into client_grants(owner_id,client_id,permissions) values($1,$2,$3)',[userId,clientId,permissions]);
      await db.query('insert into oauth_connections(owner_id,client_id,client_name,grant_version) values($1,$2,$3,$4)',
        [userId,clientId,'Fictional MCP client',grantVersion]);
      const token=await new SignJWT({client_id:clientId,travel_grant_version:grantVersion}).setProtectedHeader({alg:'ES256'})
        .setSubject(userId).setIssuer(issuer).setAudience(endpoint).setIssuedAt().setExpirationTime('10m').sign(privateKey);
      const client=new Client({name:'expense-fixture',version:'1.0'});clients.push(client);
      await client.connect(new StreamableHTTPClientTransport(new URL(endpoint),{fetch:send,requestInit:{headers:{authorization:`Bearer ${token}`}}}));
      return {client,clientId};
    };
    let dropRepaymentReply=false;
    const {client:organizer,clientId}=await connect(owner,['read','write','expenses'],async(input,init)=>{
      const response=await fetch(input,init);
      const request=typeof init?.body==='string'?JSON.parse(init.body):null;
      if(dropRepaymentReply&&request?.method==='tools/call'&&request.params.name==='save_trip_repayment'){
        dropRepaymentReply=false;
        const discarded=await response.json();
        assert.equal(typeof discarded.result?.structuredContent?.repaymentId,'string');
        throw Error('Fixture lost the repayment response after commit');
      }
      return response;
    });
    const {tools}=await organizer.listTools();
    for(const name of ['get_trip_expenses','manage_trip_traveler','save_trip_expense','save_trip_repayment','void_trip_expense','void_trip_repayment']){
      const tool=tools.find(entry=>entry.name===name);assert.ok(tool,name);
      assert.equal(tool.annotations?.readOnlyHint,name==='get_trip_expenses');
      assert.equal(tool.annotations?.destructiveHint,name.startsWith('void_'));
      assert.equal(tool.annotations?.openWorldHint,false);
    }
    assert.deepEqual(Object.keys(tools.find(tool=>tool.name==='get_trip_expenses')!.inputSchema.properties!),['tripId']);
    assert.ok(tools.find(tool=>tool.name==='void_trip_repayment')!.inputSchema.required?.includes('confirmed'));
    const {tripId}=await call(organizer,'create_trip',{...trip,idempotencyKey:randomUUID()});
    const read=(client=organizer)=>call(client,'get_trip_expenses',{tripId}) as Promise<RepaymentLedger&{currencyMinorUnits:Record<string,number>}>;
    const write=(name:string,expectedRevision:number,data:Record<string,unknown>)=>
      call(organizer,name,{tripId,expectedRevision,idempotencyKey:randomUUID(),...data});
    const travelerIds:string[]=[];
    let itineraryRevision=(await call(organizer,'get_itinerary',{tripId})).revision;
    for(let index=1;index<=9;index++){
      const added=await write('manage_trip_traveler',itineraryRevision,{change:{action:'add',name:`Fictional traveler ${index}`}});
      travelerIds.push(added.travelerId);itineraryRevision=added.revision;
    }
    const [payer,full,partial]=travelerIds as [string,string,string,...string[]];
    const untouched=await read();
    assert.equal(untouched.revision,0,'roster edits have their own itinerary revision');
    assert.deepEqual(untouched.travelers.map(person=>person.id),travelerIds);
    assert.equal((await db.query('select count(*)::int as count from itinerary_members')).rows[0]!.count,0);
    const expense={title:'Fictional lodge expense',paidOn,payerId:payer,currency:'GBP',amountMinor:450000,travelerIds};
    const savedExpense=await write('save_trip_expense',untouched.revision,{expense});
    const before=await read();
    assert.equal(before.expenses[0]!.id,savedExpense.expenseId);
    assert.equal(before.expenses[0]!.revision,savedExpense.revision);
    assert.deepEqual(before.expenses[0]!.shares,travelerIds.slice().sort().map(travelerId=>({travelerId,amountMinor:50000})));
    const initialGBP=before.currencySummaries[0]!;
    assert.equal(initialGBP.suggestions.find(transfer=>transfer.fromTravelerId===full)?.amountMinor,50000);
    assert.deepEqual(before.repayments,[],'suggestions never create a repayment');

    const repay=(fromTravelerId:string,amountMinor:number,currency='GBP')=>({fromTravelerId,toTravelerId:payer,paidOn,currency,amountMinor});
    const recordedFull=await write('save_trip_repayment',before.revision,{repayment:repay(full,50000)});
    const partialArgs={tripId,expectedRevision:recordedFull.revision,idempotencyKey:randomUUID(),
      repayment:{...repay(partial,20000),note:'Fictional partial transfer'}};
    dropRepaymentReply=true;
    await assert.rejects(invoke(organizer,'save_trip_repayment',partialArgs),/Fixture lost the repayment response/);
    const verifiedPartial=(await read()).repayments.find(entry=>entry.fromTravelerId===partial)!;
    const recovered=await call(organizer,'save_trip_repayment',partialArgs);
    assert.equal(recovered.repaymentId,verifiedPartial.id);
    assert.equal(recovered.revision,verifiedPartial.revision);
    await reject(organizer,'save_trip_repayment',{...partialArgs,repayment:repay(partial,20001)},'IDEMPOTENCY_CONFLICT');
    await reject(organizer,'save_trip_repayment',{...partialArgs,idempotencyKey:randomUUID()},'REVISION_CONFLICT');
    const settled=await read(),gbp=settled.currencySummaries[0]!;
    const balance=(group:typeof gbp,travelerId:string)=>group.balances.find(item=>item.travelerId===travelerId)!.balanceMinor;
    assert.equal(settled.revision,3);
    assert.equal(settled.repayments.length,2);
    assert.equal(settled.repaymentHistory.length,2);
    assert.equal(settled.repayments.find(entry=>entry.id===recordedFull.repaymentId)?.amountMinor,50000);
    assert.deepEqual(settled.expenses,before.expenses);
    assert.deepEqual(gbp.balances.map(({paidMinor,shareMinor})=>({paidMinor,shareMinor})),
      initialGBP.balances.map(({paidMinor,shareMinor})=>({paidMinor,shareMinor})));
    assert.deepEqual([balance(gbp,full),balance(gbp,partial),balance(gbp,payer)],[0,-30000,330000]);
    const {currencyMinorUnits,...ledger}=settled;
    assert.deepEqual([currencyMinorUnits.GBP,currencyMinorUnits.JPY,currencyMinorUnits.KWD],[2,0,3]);
    assert.deepEqual(await core.callFromWeb('get_trip_expenses',{tripId,repaymentAware:true},owner),ledger);

    const {client:legacy}=await connect(owner,['read','write']);
    const {client:readOnly}=await connect(owner,['read','expenses']);
    const {client:member}=await connect(editor,['read','write','expenses']);
    const {client:viewOnly}=await connect(viewer,['read','expenses']);
    const {client:nonmember}=await connect(full,['read','write','expenses']);
    await reject(legacy,'get_trip_expenses',{tripId},'EXPENSE_ACCESS_REQUIRED');
    await reject(legacy,'save_trip_repayment',partialArgs,'EXPENSE_ACCESS_REQUIRED');
    const rosterBefore=await core.callFromWeb('get_itinerary',{tripId},owner);
    for(const change of [{action:'add',name:'Unauthorized traveler'},{action:'rename',id:partial,name:'Unauthorized rename'},
      {action:'archive',id:partial},{action:'restore',id:partial}]){
      await reject(legacy,'manage_trip_traveler',{tripId,expectedRevision:itineraryRevision,change,idempotencyKey:randomUUID()},'EXPENSE_ACCESS_REQUIRED');
    }
    const rosterAfter=await core.callFromWeb('get_itinerary',{tripId},owner);
    assert.equal(rosterAfter.revision,rosterBefore.revision);
    assert.deepEqual(rosterAfter.travelers,rosterBefore.travelers);
    assert.deepEqual(rosterAfter.history,rosterBefore.history);
    await reject(nonmember,'get_trip_expenses',{tripId},'FORBIDDEN_OR_NOT_FOUND');
    assert.equal((await read(readOnly)).owner,true);
    const invite=await web('create_itinerary_invite',{tripId,label:'Fictional editor',role:'editor'});
    await web('accept_itinerary_invite',{token:invite.token,displayName:'Fixture editor'},editor);
    const viewInvite=await web('create_itinerary_invite',{tripId,label:'Fictional viewer',role:'viewer'});
    await web('accept_itinerary_invite',{token:viewInvite.token,displayName:'Fixture viewer'},viewer);
    for(const collaborator of [member,viewOnly]){
      const projected=await read(collaborator);
      assert.equal(projected.owner,false);
      assert.deepEqual(projected.repayments,settled.repayments);
      assert.deepEqual(projected.history,[]);
      assert.deepEqual(projected.repaymentHistory,[]);
    }
    for(const unauthorized of [readOnly,member,viewOnly,nonmember]){
      await reject(unauthorized,'save_trip_repayment',partialArgs,'FORBIDDEN_OR_NOT_FOUND');
      await reject(unauthorized,'save_trip_expense',{tripId,expectedRevision:3,expense,idempotencyKey:randomUUID()},'FORBIDDEN_OR_NOT_FOUND');
      await reject(unauthorized,'manage_trip_traveler',{tripId,expectedRevision:itineraryRevision,change:{action:'add',name:'Forbidden'},idempotencyKey:randomUUID()},'FORBIDDEN_OR_NOT_FOUND');
    }
    const archived=await write('manage_trip_traveler',itineraryRevision,{change:{action:'archive',id:partial}});
    assert.deepEqual((await read(member)).travelers.find(person=>person.id===partial),{id:partial,archived:true,name:''});
    const restored=await write('manage_trip_traveler',archived.revision,{change:{action:'restore',id:partial}});
    const renamed=await write('manage_trip_traveler',restored.revision,{change:{action:'rename',id:partial,name:'Fictional renamed traveler'}});
    assert.equal(renamed.travelerId,partial);
    assert.equal((await read()).travelers.find(person=>person.id===partial)?.name,'Fictional renamed traveler');

    for(const [invalid,code] of [[repay(randomUUID(),20000),'VALIDATION_ERROR'],[repay(partial,12.5),'VALIDATION_ERROR'],
      [repay(partial,20000,'ZZZ'),'VALIDATION_ERROR'],[repay(partial,0),'VALIDATION_ERROR']] as const){
      await reject(organizer,'save_trip_repayment',{...partialArgs,expectedRevision:3,idempotencyKey:randomUUID(),repayment:invalid},code);
    }
    await reject(organizer,'save_trip_repayment',{...partialArgs,expectedRevision:3,idempotencyKey:randomUUID(),repaymentId:randomUUID()},'FORBIDDEN_OR_NOT_FOUND');
    const overpaid=await write('save_trip_repayment',3,{repaymentId:recovered.repaymentId,repayment:repay(partial,60000)});
    const overpaidLedger=await read();
    assert.equal(balance(overpaidLedger.currencySummaries[0]!,partial),10000);
    assert.deepEqual(overpaidLedger.repaymentHistory.filter(event=>event.id===recovered.repaymentId).map(event=>[event.action,event.amountMinor]),
      [['corrected',60000],['recorded',20000]]);
    const yen=await write('save_trip_expense',overpaid.revision,{expense:{...expense,currency:'JPY',amountMinor:1501,travelerIds:[payer,partial]}});
    const corrected=await write('save_trip_expense',yen.revision,{expenseId:yen.expenseId,
      expense:{...expense,currency:'JPY',amountMinor:1503,travelerIds:[payer,partial]}});
    const mixed=await read();
    assert.deepEqual(mixed.currencySummaries[0],overpaidLedger.currencySummaries[0]);
    assert.equal(mixed.currencySummaries[1]!.currency,'JPY');
    assert.equal(mixed.expenses.find(entry=>entry.id===yen.expenseId)?.shares.reduce((total,share)=>total+share.amountMinor,0),1503);

    const voidRepayment={tripId,expectedRevision:corrected.revision,repaymentId:recovered.repaymentId,idempotencyKey:randomUUID()};
    await reject(organizer,'void_trip_repayment',voidRepayment,'VALIDATION_ERROR');
    await reject(member,'void_trip_repayment',{...voidRepayment,confirmed:true},'FORBIDDEN_OR_NOT_FOUND');
    const voided=await call(organizer,'void_trip_repayment',{...voidRepayment,confirmed:true});
    assert.deepEqual(await web('void_trip_repayment',voidRepayment),voided,'web and MCP share a retry fingerprint');
    await write('void_trip_expense',voided.revision,{expenseId:yen.expenseId,confirmed:true});
    const final=await read();
    assert.equal(final.revision,8);
    assert.deepEqual(final.expenses,before.expenses);
    assert.equal(final.repayments.length,1);
    assert.equal(balance(final.currencySummaries[0]!,partial),-50000);
    assert.deepEqual(final.history.filter(event=>event.id===yen.expenseId).map(event=>event.action),['voided','corrected','recorded']);
    assert.deepEqual(final.repaymentHistory.filter(event=>event.id===recovered.repaymentId).map(event=>event.action),['voided','corrected','recorded']);
    assert.equal((await db.query('select count(*)::int as count from trip_expense_events where trip_id=$1',[tripId])).rows[0]!.count,8);

    const item=await write('add_itinerary_item',renamed.revision,{item:{type:'activity',title:'Fictional itinerary item',startDate:paidOn,
      endDate:null,startTime:null,endTime:null,timeZone:null,endTimeZone:null,location:'',url:null,notes:'',openQuestion:'',status:'tentative',bookingNote:''}});
    const link=await web('create_itinerary_view_link',{tripId,label:'Fictional link'});
    const post=(path:string,data:Record<string,unknown>,authorization?:string)=>fetch(`${origin}${path}`,{method:'POST',
      headers:{origin,'content-type':'application/json',...(authorization?{authorization}:{})},body:JSON.stringify(data)});
    assert.equal((await post('/mcp',{jsonrpc:'2.0',id:1,method:'tools/list'},`Bearer ${link.token}`)).status,401);
    assert.equal((await post('/mcp',{jsonrpc:'2.0',id:1,method:'tools/list'},`Bearer ${directToken}`)).status,401);
    const shared=await post('/itinerary-share/read',{token:link.token});assert.equal(shared.status,200);
    assert.doesNotMatch(await shared.text(),/expenses|repayments|currencySummaries|Fictional lodge expense/);
    const exportBody={itemIds:[item.itemId],expectedRevision:item.revision};
    for(const [path,auth,data] of [
      ['/itinerary-share/calendar-export',undefined,{...exportBody,token:link.token}],
      ['/itinerary-api/calendar-export',`Bearer ${directToken}`,{...exportBody,tripId}],
    ] as const){
      const exported=await post(path,data,auth);assert.equal(exported.status,200);
      const ics=await (await fetch(`${origin}${(await exported.json()).url}`)).text();
      assert.match(ics,/Fictional itinerary item/);
      assert.doesNotMatch(ics,/Fictional lodge expense|Fictional partial transfer/);
    }
    await web('revoke_itinerary_access',{tripId,inviteId:invite.inviteId});
    await reject(member,'get_trip_expenses',{tripId},'FORBIDDEN_OR_NOT_FOUND');
    await db.query('update client_grants set revoked_at=now() where owner_id=$1 and client_id=$2',[owner,clientId]);
    await reject(organizer,'get_trip_expenses',{tripId},'FORBIDDEN_OR_NOT_FOUND');
    await reject(organizer,'save_trip_repayment',partialArgs,'FORBIDDEN_OR_NOT_FOUND');
  }finally{
    await Promise.all(clients.map(client=>client.close()));
    await new Promise<void>(resolve=>http.close(()=>resolve()));
    await db.close();
  }
});
