import json
cols=[];fields=[];rels=[]
def col(name,label,icon,note,tpl,**kw):
    cols.append(dict(name=name,label=label,icon=icon,note=note,displayTemplate=tpl,storageMode='jsonb',primaryKeyType='nanoid',**kw))
order={}
def f(c,name,type='string',interface='input',**kw):
    order[c]=order.get(c,0)+1
    fields.append(dict(collection=c,field=name,type=type,interface=interface,sortOrder=order[c],**kw))
def choice(c,name,opts,default,**kw):
    f(c,name,'string','select-dropdown',options={'choices':[{'text':t,'value':v} for v,t in opts]},
      validation={'rules':[{'rule':'choices','options':[v for v,_ in opts]}]},defaultValue=default,**kw)
def m2o(c,name,one,required=False,on='set null',**kw):
    o={'collection':one,'displayField':'key' if one=='issues' else 'name'}; kw.update(display='relation',displayOptions=o,options=dict(o))
    if required: f(c,name,'string','relation-m2o',required=True,**kw)
    else: f(c,name,'string','relation-m2o',nullable=True,**kw)
    rels.append(dict(manyCollection=c,manyField=name,oneCollection=one,type='m2o',onDelete=on,aliasField=name))
def text(c,name,**kw): f(c,name,'text','input-multiline',nullable=True,**kw)
def dt(c,name,**kw): f(c,name,'timestamp','datetime',nullable=True,**kw)

col('members','Members','person','Team member profiles used as assignee, reporter and lead. Not login accounts: members cannot sign in.','{{name}}')
f('members','name',required=True); f('members','handle',required=True,unique=True,note='Short unique name, e.g. "ana".')
f('members','email',nullable=True); f('members','job_title',nullable=True); f('members','active','boolean','boolean',defaultValue=True)

col('projects','Projects','folder','Projects. Every issue, sprint, epic, version and component belongs to one project.','{{key}} — {{name}}')
f('projects','name',required=True); f('projects','key',required=True,unique=True,note='Short uppercase prefix of issue keys, e.g. "DEMO".')
text('projects','description'); m2o('projects','lead','members')
choice('projects','state',[('active','Active'),('archived','Archived')],'active')

col('issue_types','Issue types','category','Kinds of issue: story, task, bug, sub-task. Editable per site.','{{name}}',sortField='sort')
f('issue_types','name',required=True); f('issue_types','key',required=True,unique=True)
f('issue_types','is_subtask','boolean','boolean',defaultValue=False); f('issue_types','sort','integer','input',nullable=True)

col('statuses','Statuses','flag','Workflow statuses. Each status is a board column; "category" groups them into to do / in progress / done.','{{name}}',sortField='sort')
f('statuses','name',required=True); f('statuses','key',required=True,unique=True)
choice('statuses','category',[('todo','To do'),('in_progress','In progress'),('done','Done')],'todo')
f('statuses','sort','integer','input',nullable=True,note='Column order on a board, left to right.')

col('priorities','Priorities','priority_high','Issue priorities, highest rank first.','{{name}}',sortField='rank')
f('priorities','name',required=True); f('priorities','key',required=True,unique=True); f('priorities','rank','integer','input',nullable=True)

col('labels','Labels','label','Free labels attached to issues through issue_labels.','{{name}}')
f('labels','name',required=True); f('labels','key',required=True,unique=True)

col('components','Components','widgets','Parts of a project (e.g. API, Web) an issue belongs to.','{{name}}')
f('components','name',required=True); m2o('components','project','projects',required=True,on='cascade'); m2o('components','lead','members'); text('components','description')

col('versions','Versions','new_releases','Releases of a project. Issues point at the version that fixes them.','{{name}}')
f('versions','name',required=True); m2o('versions','project','projects',required=True,on='cascade')
choice('versions','state',[('unreleased','Unreleased'),('released','Released'),('archived','Archived')],'unreleased')
dt('versions','start_date'); dt('versions','release_date'); text('versions','description')

col('sprints','Sprints','sprint','Time-boxed iterations of a project.','{{name}}')
f('sprints','name',required=True); m2o('sprints','project','projects',required=True,on='cascade'); text('sprints','goal')
choice('sprints','state',[('future','Future'),('active','Active'),('closed','Closed')],'future')
dt('sprints','start_date'); dt('sprints','end_date'); dt('sprints','completed_at')

col('epics','Epics','bolt','Large bodies of work that group issues of a project.','{{name}}')
f('epics','name',required=True); m2o('epics','project','projects',required=True,on='cascade'); text('epics','summary')
choice('epics','state',[('todo','To do'),('in_progress','In progress'),('done','Done')],'todo')
dt('epics','start_date'); dt('epics','due_date')

col('issues','Issues','task','Work items: stories, tasks, bugs and sub-tasks.','{{key}} {{summary}}',sortField='rank')
f('issues','key',required=True,unique=True,note='Unique issue key, e.g. "DEMO-12". Entered by the creator: template v1 has no auto-numbering.')
f('issues','summary',required=True); text('issues','description')
m2o('issues','project','projects',required=True,on='restrict'); m2o('issues','issue_type','issue_types',required=True,on='restrict')
m2o('issues','workflow_status','statuses',required=True,on='restrict',label='Status',note='Named workflow_status because every item already has a system publication status.'); m2o('issues','priority','priorities')
m2o('issues','assignee','members'); m2o('issues','reporter','members')
m2o('issues','parent','issues',note='Parent issue of a sub-task.'); m2o('issues','epic','epics'); m2o('issues','sprint','sprints')
m2o('issues','fix_version','versions'); m2o('issues','component','components')
f('issues','story_points','integer','input',nullable=True); f('issues','rank','integer','input',nullable=True,note='Backlog order, lowest first.')
choice('issues','resolution',[('unresolved','Unresolved'),('done','Done'),('wont_do','Won\'t do'),('duplicate','Duplicate')],'unresolved')
dt('issues','due_date'); dt('issues','resolved_at')

col('issue_labels','Issue labels','link','Junction: which labels an issue carries.','{{issue}} / {{label}}')
m2o('issue_labels','issue','issues',required=True,on='cascade'); m2o('issue_labels','label','labels',required=True,on='cascade')

col('issue_links','Issue links','link','Directed links between two issues (blocks, relates to, duplicates).','{{link_type}}')
m2o('issue_links','source','issues',required=True,on='cascade'); m2o('issue_links','target','issues',required=True,on='cascade')
choice('issue_links','link_type',[('blocks','Blocks'),('relates','Relates to'),('duplicates','Duplicates')],'relates')

col('comments','Comments','comment','Comments on an issue.','{{body}}')
m2o('comments','issue','issues',required=True,on='cascade'); m2o('comments','author','members'); f('comments','body','text','input-multiline',required=True)

recs=[]
def r(key,c,values,**refs):
    d=dict(key=key,collection=c,values=values)
    if refs: d['references']=refs
    recs.append(d)
r('m-ana','members',dict(name='Ana Example',handle='ana',job_title='Engineering lead',active=True))
r('m-bo','members',dict(name='Bo Sample',handle='bo',job_title='Developer',active=True))
r('m-chi','members',dict(name='Chi Demo',handle='chi',job_title='QA',active=True))
r('p-demo','projects',dict(name='Demo project',key='DEMO',description='Synthetic demo project.',state='active'),lead='m-ana')
for i,(k,n,s) in enumerate([('story','Story',False),('task','Task',False),('bug','Bug',False),('subtask','Sub-task',True)]):
    r('t-'+k,'issue_types',dict(name=n,key=k,is_subtask=s,sort=i+1))
for i,(k,n,c) in enumerate([('todo','To do','todo'),('in_progress','In progress','in_progress'),('in_review','In review','in_progress'),('done','Done','done')]):
    r('s-'+k,'statuses',dict(name=n,key=k,category=c,sort=i+1))
for i,(k,n) in enumerate([('highest','Highest'),('high','High'),('medium','Medium'),('low','Low')]):
    r('pr-'+k,'priorities',dict(name=n,key=k,rank=i+1))
r('l-backend','labels',dict(name='backend',key='backend')); r('l-ux','labels',dict(name='ux',key='ux'))
r('c-api','components',dict(name='API'),project='p-demo',lead='m-bo')
r('c-web','components',dict(name='Web'),project='p-demo')
r('v-1','versions',dict(name='1.0',state='released',release_date='2026-01-15T00:00:00.000Z'),project='p-demo')
r('v-2','versions',dict(name='1.1',state='unreleased'),project='p-demo')
r('sp-1','sprints',dict(name='Sprint 1',goal='First slice.',state='closed',start_date='2026-01-05T00:00:00.000Z',end_date='2026-01-16T00:00:00.000Z',completed_at='2026-01-16T15:00:00.000Z'),project='p-demo')
r('sp-2','sprints',dict(name='Sprint 2',goal='Search and filters.',state='active',start_date='2026-01-19T00:00:00.000Z',end_date='2026-01-30T00:00:00.000Z'),project='p-demo')
r('e-onboard','epics',dict(name='Onboarding',summary='First-run experience.',state='in_progress'),project='p-demo')
r('e-search','epics',dict(name='Search',state='todo'),project='p-demo')
iss=[
 ('i-1','DEMO-1','Sign-up form','story','done','high','ana','sp-1','e-onboard','v-1','c-web',5,'done'),
 ('i-2','DEMO-2','Welcome email','task','done','medium','bo','sp-1','e-onboard','v-1','c-api',3,'done'),
 ('i-3','DEMO-3','Search box on the list page','story','in_progress','high','bo','sp-2','e-search','v-2','c-web',5,'unresolved'),
 ('i-4','DEMO-4','Search API','story','in_review','highest','ana','sp-2','e-search','v-2','c-api',8,'unresolved'),
 ('i-5','DEMO-5','Search returns archived items','bug','todo','high','chi','sp-2','e-search','v-2','c-api',2,'unresolved'),
 ('i-6','DEMO-6','Saved filters','story','todo','medium',None,None,'e-search',None,'c-web',5,'unresolved'),
 ('i-7','DEMO-7','Empty state for the backlog','task','todo','low',None,None,None,None,'c-web',1,'unresolved'),
]
for n,(k,key,summ,t,s,p,a,sp,e,v,c,pts,res) in enumerate(iss):
    refs=dict(project='p-demo',issue_type='t-'+t,workflow_status='s-'+s,priority='pr-'+p,reporter='m-ana')
    if a: refs['assignee']='m-'+a
    if sp: refs['sprint']=sp
    if e: refs['epic']=e
    if v: refs['fix_version']=v
    if c: refs['component']=c
    vals=dict(key=key,summary=summ,story_points=pts,rank=n+1,resolution=res)
    if res=='done': vals['resolved_at']='2026-01-15T10:00:00.000Z'
    r(k,'issues',vals,**refs)
r('i-8','issues',dict(key='DEMO-8',summary='Index the summary field',rank=8,story_points=2,resolution='unresolved'),project='p-demo',issue_type='t-subtask',workflow_status='s-todo',priority='pr-medium',parent='i-4',assignee='m-bo',sprint='sp-2',reporter='m-ana')
r('il-1','issue_labels',{},issue='i-4',label='l-backend'); r('il-2','issue_labels',{},issue='i-3',label='l-ux'); r('il-3','issue_labels',{},issue='i-5',label='l-backend')
r('lk-1','issue_links',dict(link_type='blocks'),source='i-4',target='i-3'); r('lk-2','issue_links',dict(link_type='relates'),source='i-5',target='i-4')
r('cm-1','comments',dict(body='API contract is in review.'),issue='i-4',author='m-ana')
r('cm-2','comments',dict(body='Reproduced on the demo data.'),issue='i-5',author='m-chi')
r('cm-3','comments',dict(body='Shipped in 1.0.'),issue='i-1',author='m-bo')

doc=dict(formatVersion='lumibase.template@v1',slug='issue-tracker',displayName='Issue tracker',templateVersion='0.1.0',
 description='A project and issue tracking backend: projects, issues with types, statuses and priorities, sprints, epics, versions, components, labels, issue links and comments. Content model only: no board view, no workflow rules, no notifications, no user accounts.',
 compatibility=dict(cmsVersionRange='>=2.4.0 <3.0.0',storageModes=['jsonb']),
 config=dict(version='lumibase.config@v1',collections=cols,fields=fields,relations=rels),
 seedPacks=dict(demo=dict(description='Synthetic demo project with 8 issues across two sprints. No real people, accounts, files or secrets.',records=recs)))
open(__import__('os').path.join(__import__('os').path.dirname(__import__('os').path.abspath(__file__)),'issue-tracker.template.json'),'w').write(json.dumps(doc,indent=2,ensure_ascii=False)+'\n')
print(len(cols),len(fields),len(rels),len(recs))
