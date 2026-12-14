"""Account-wide read view; original stores and deletion authority keep provenance."""
from concurrent.futures import ThreadPoolExecutor
import json
import math
from qq_identity import namespace
from privacy_ledger import PrivacyBlocked


class SharedMemory:
    def __init__(self, data, queue, gateway):
        self.data, self.queue, self.gateway = data, queue, gateway

    def enabled(self):
        try:
            return json.loads((self.data/'companion/memory-sharing.json').read_text(encoding='utf-8-sig')).get('mode') == 'account'
        except FileNotFoundError:
            return False

    def members(self, identity):
        found = {}
        with self.queue.connection() as db:
            rows = db.execute('SELECT DISTINCT namespace,app_id,scope,peer_id FROM evidence_events WHERE app_id=?', (identity['appId'],)).fetchall()
        for row in rows:
            candidate = dict(appId=row['app_id'],scope=row['scope'],peerId=row['peer_id'])
            if candidate['scope'] not in ('c2c','group') or namespace(candidate) != row['namespace']:
                raise PermissionError('Shared memory origin mismatch')
            found[row['namespace']] = dict(namespace=row['namespace'],**candidate)
        found.setdefault(namespace(identity),dict(namespace=namespace(identity),**{k:identity[k] for k in ('appId','scope','peerId')}))
        if len(found)>64:
            raise ValueError('Shared memory member budget exceeded')
        return list(found.values())

    def read(self, identity, query=None, limit=6):
        if not self.enabled():
            raise PermissionError('Account memory sharing is not enabled')
        if query is not None and (not isinstance(query,str) or not query.strip() or len(query)>4000):
            raise ValueError('Bounded query required')
        limit=max(1,min(int(limit),20));members=self.members(identity)
        # Four existing spaces run concurrently; do not multiply recall latency.
        def fetch(member):
            ns=member['namespace']
            return member, self.gateway.list(ns,limit) if query is None else self.gateway.recall(ns,query,limit)
        with ThreadPoolExecutor(max_workers=min(4,len(members))) as executor:
            batches=list(executor.map(fetch,members))
        memories=[];proof=[]
        for member,result in batches:
            proof.append({**member,'version':result['privacy_version']})
            for memory in result['memories']:
                memories.append({**memory,'origin_namespace':member['namespace'],'origin_scope':member['scope']})
        # Scores can be absent; exact topic matches provide a stable tie-breaker.
        from history_recall import terms
        needles=terms(query or '')
        def score(memory):
            number=memory.get('score');number=number if isinstance(number,(int,float)) and math.isfinite(number) else 0
            return (sum(t in memory['content'] for t in needles),number)
        memories.sort(key=score,reverse=True)
        if query is None:
            # A list must not hide every later origin behind the first bank's page.
            selected=[{**m,'origin_namespace':member['namespace'],'origin_scope':member['scope']} for index in range(limit) for member,result in batches for m in result['memories'][index:index+1]][:limit]
        else:
            selected=memories[:limit]
        sources=[]
        if query is not None:
            from memory_lifecycle import sources_from_meta
            for member in proof:
                ids=list(dict.fromkeys(i for m in selected if m['origin_namespace']==member['namespace'] for i in sorted(sources_from_meta(m))))[:3]
                if ids:
                    expanded=self.gateway.recall_sources(member['namespace'],ids)
                    sources.extend({**s,'origin_namespace':member['namespace'],'origin_scope':member['scope']} for s in expanded['sources'])
        # One authority transaction fences the whole result against any origin's deletion.
        with self.gateway.ledger.db(write=True) as db:
            for member in proof:
                state=self.gateway.ledger.state(member['namespace'],db)
                if state['pending'] or state['version']!=member['version']:
                    raise PrivacyBlocked('Shared memory origin changed')
        current=next(m for m in proof if m['namespace']==namespace(identity))
        return dict(memories=selected,original_sources=sources,privacy_version=current['version'],pool_proof=proof,engine=self.gateway.adapter.name,shared=True)

    def history(self,identity,query,current_message_id,**filters):
        if not self.enabled():raise PermissionError('Account memory sharing is not enabled')
        with self.queue.connection() as db:
            current=db.execute("SELECT seq FROM evidence_events WHERE namespace=? AND platform_message_id=? AND role='user'",(namespace(identity),current_message_id)).fetchone()
        if current is None:raise PermissionError('Current history source required')
        proof=[];sources=[];episodes=[]
        for member in self.members(identity):
            result=self.gateway.recall_history(member['namespace'],query,current_message_id=current_message_id,before_sequence=current['seq'],**filters)
            proof.append({**member,'version':result['privacy_version']})
            sources.extend({**s,'origin_namespace':member['namespace'],'origin_scope':member['scope']} for s in result['sources'])
            episodes.extend({**e,'origin_namespace':member['namespace']} for e in result['episodes'])
        from history_recall import terms
        needles=terms(query);sources.sort(key=lambda s:sum(t in s['text'] for t in needles),reverse=True)
        self.fence(proof)
        return dict(sources=sources[:6],episodes=episodes[:4],pool_proof=proof,privacy_version=next(p['version'] for p in proof if p['namespace']==namespace(identity)),coverage=dict(claim='available-records-only',scope='account'),shared=True)

    def sources(self,identity,ids):
        if not self.enabled():raise PermissionError('Account memory sharing is not enabled')
        if not isinstance(ids,list) or not 1<=len(ids)<=6 or not all(isinstance(i,str) and len(i)<=128 for i in ids):raise ValueError('Bounded source IDs required')
        proof=[];sources=[];seen=set()
        with self.queue.connection() as db:
            owners={r['id']:r['namespace'] for i in ids for r in db.execute('SELECT id,namespace FROM evidence_events WHERE id=? AND app_id=?',(i,identity['appId']))}
        if len(owners)!=len(set(ids)):raise PermissionError('Source is outside this account')
        for member in self.members(identity):
            selected=[i for i in ids if owners[i]==member['namespace']]
            state=self.gateway.ledger.state(member['namespace']);proof.append({**member,'version':state['version']})
            if selected:
                result=self.gateway.recall_sources(member['namespace'],selected)
                sources.extend({**s,'origin_namespace':member['namespace'],'origin_scope':member['scope']} for s in result['sources']);seen.update(selected)
        if seen!=set(ids):raise PermissionError('Source origin missing')
        self.fence(proof)
        return dict(sources=sources,pool_proof=proof,privacy_version=next(p['version'] for p in proof if p['namespace']==namespace(identity)),shared=True)

    def fence(self,proof):
        with self.gateway.ledger.db(write=True) as db:
            for member in proof:
                state=self.gateway.ledger.state(member['namespace'],db)
                if state['pending'] or state['version']!=member['version']:raise PrivacyBlocked('Shared memory origin changed')

    def episodes(self,identity):
        if not self.enabled():raise PermissionError('Account memory sharing is not enabled')
        proof=[];episodes=[]
        for member in self.members(identity):
            state=self.gateway.ledger.state(member['namespace']);proof.append({**member,'version':state['version']})
            episodes.extend({**e,'origin_namespace':member['namespace'],'origin_scope':member['scope']} for e in self.gateway.agreements(member['namespace']))
        self.fence(proof)
        return dict(episodes=episodes[:40],pool_proof=proof,shared=True)
