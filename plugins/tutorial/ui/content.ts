export type Copy = readonly [zh: string, en: string]
export type Action = 'writing' | 'newLibrary' | 'openLibrary' | 'assistant' | 'settings' | 'tasks'

interface Choice {
  id: string
  label: Copy
  steps: Copy[]
  outcome: Copy
}

export interface Lesson {
  id: string
  summary: Copy
  level: 1 | 2 | 3
  nav: Copy
  title: Copy
  intro: Copy
  keywords: Copy
  action?: Action
  instructions: { title: Copy; terms: [Copy, Copy][] } | { title: Copy; steps: Copy[] } | { title: Copy; choices: Choice[] }
  related?: { id: string; choice?: string; label: Copy }[]
  tip?: { title: Copy; text: Copy }
}

export const quickStart: Lesson[] = [
  {
    id: 'create', level: 1,
    summary: ['从空白页、一句话、文稿或视频开始。', 'Start from scratch, a premise, a manuscript or a video.'],
    nav: ['建立故事库', 'Create a library'],
    title: ['建立第一个故事库', 'Create your first story library'],
    intro: ['故事库把人物、情节和伏笔存成可以互相引用的记录。选择起点，建立自己的库。',
      'A story library keeps characters, events, and plot threads in records you can link. Choose a starting point and follow the steps to create your own.'],
    keywords: ['新建 故事库 .db 小说 剧本 短剧 开场 导入 建库 txt markdown epub mp4',
      'new database db novel screenplay script opening import TXT Markdown EPUB MP4'],
    action: 'newLibrary',
    instructions: {
      title: ['你手头有什么？', 'What are you starting with?'],
      choices: [
        {
          id: 'blank', label: ['从零开始', 'Nothing yet'],
          steps: [
            ['在「新建故事库」中选「空白故事库」，填写故事标题和体裁。', 'In New Story Library, choose Blank Library and enter a title and genre.'],
            ['点「保存位置…」选一个新文件，再点「创建故事库」。', 'Choose a new file under Save Location, then select Create Story Library.'],
            ['看到「故事库已创建」后，点「打开故事库」。', 'When creation is complete, select Open Story Library.'],
          ],
          outcome: ['你会得到一个本地 .db 文件。空白库可以离线创建。', 'You’ll have a local .db file. You can create a blank library offline.'],
        },
        {
          id: 'seed', label: ['一句话设想', 'A premise'],
          steps: [
            ['先保存文本模型配置。在「新建故事库」中选「从一句话创建」。', 'Save your text model settings first. In New Story Library, choose Start from a Premise.'],
            ['写一句带冲突的设想。选择体裁和开场方案数量（默认 3 个，最多 16 个），再点「生成开场方案」。', 'Enter a premise with a conflict. Choose a genre and the number of openings (3 by default, up to 16), then select Generate Openings.'],
            ['选一个方案，核对故事标题、开场正文以及生成的节点和关联。选择保存位置，再点「确认开场并创建故事库」。', 'Pick an opening and review the title, opening text, and generated records and links. Choose where to save the library, then confirm the opening and create it.'],
          ],
          outcome: ['开场方案可先编辑，确认后才会写入故事库。', 'You can edit the opening before confirming and saving it to the library.'],
        },
        {
          id: 'text', label: ['已有文稿', 'A manuscript'],
          steps: [
            ['先保存文本模型配置，然后在「新建故事库」中选「导入文本」。', 'Save your text model settings, then choose Import Text in New Story Library.'],
            ['选择 .txt、.md 或 .epub 文件，选好体裁和保存位置，再点「创建故事库」。', 'Choose a .txt, .md, or .epub file, select a genre and save location, then select Create Story Library.'],
            ['打开生成的库，从「审阅」核对导入结果。', 'Open the resulting library and use Review to check the import.'],
          ],
          outcome: ['导入会把文稿整理为人物、情节、关系等可引用的记录。', 'The import turns the manuscript into records you can reference, such as characters, events, and relationships.'],
        },
        {
          id: 'video', label: ['已有视频', 'A video'],
          steps: [
            ['配置文本模型和能读图的视觉模型。', 'Set up a text model and a vision model that can read images.'],
            ['在「新建故事库」中选「导入视频」，选择源文件和保存位置，再点「创建故事库」。', 'Choose Import Video in New Story Library, select the source file and save location, then select Create Story Library.'],
            ['在「任务管理」查看导入进度。完成后打开库，到「轨道」核对时序。', 'Follow the import in Task Manager. When it finishes, open the library and check the timing in Tracks.'],
          ],
          outcome: ['视频会被整理为带时间信息的拍、场景和镜头。', 'The import creates beats, scenes, and shots with timing information.'],
        },
      ],
    },
    related: [{ id: 'models', label: ['先配置模型', 'Set up a model first'] }],
  },
  {
    id: 'writing', level: 1,
    summary: ['写下第一段，用正文页助手改稿，核对后入库。', 'Draft, revise with the in-page assistant and save.'],
    nav: ['开始创作', 'Start writing'],
    title: ['写完并保存第一章', 'Write and save a chapter'],
    intro: ['正文会保留本机草稿。使用正文页助手前，先配置文本模型。', 'Writing keeps a local draft. Set up a text model before using the in-page assistant.'],
    keywords: ['正文 章节 稿件 工作空间 未入库 草稿 锁定 蓝色 段落 查找 替换 保存 快捷键 关联 批注 增量 对比 改动 撤销 狐狸 采纳 忽略 页内 定位',
      'writing manuscript chapter workspace draft lock paragraph find replace save shortcuts link note delta compare changes undo inline accept ignore fox'],
    action: 'writing',
    instructions: {
      title: ['从草稿到入库', 'From draft to library'],
      choices: [
        {
          id: 'chapter', label: ['写作与入库', 'Write and save'],
          steps: [
            ['打开「正文」。空白库先填写稿件和章节标题，点「创建并开始写作」。已有稿件可从标题旁的下拉菜单选择章节。', 'Open Writing. For a blank library, enter manuscript and chapter titles and start writing. Otherwise, use the menu by the title to switch chapters.'],
            ['选中文字，用浮动工具栏加粗、写批注或关联到节点和段落。在目标处可以沿反向引用回到原文。', 'Select text to format it, add a note, or link a record, note or another paragraph. Follow the backlink from the destination to return.'],
            ['用 Ctrl / ⌘ + F 查找，Ctrl / ⌘ + H 替换。锁定编辑后仍可查找。「设置 → 快捷键」可改按键，「设置 → 外观」可改编辑器字体和字号。', 'Use Ctrl / ⌘ + F to find and Ctrl / ⌘ + H to replace. Find still works when locked. In Settings, use Shortcuts to change keys or Appearance to change the editor font and size.'],
            ['段号旁的绿线表示新增，蓝线表示修改，红线表示删除。打开「查看对比改动」，可逐处恢复库中正文。', 'Green marks additions, blue marks edits and red marks deletions. Open Compare Changes to restore individual passages.'],
            ['打开「整理入库」，选「不分析直接写入」可保留编排。也可先「分析入库内容」，核对场、镜头、拍和关联，勾选后「确认并写入」。', 'Save directly to keep the arrangement and store your text and notes. Or analyze changes, review scenes, shots, beats and links, then confirm your selection.'],
          ],
          outcome: ['入库后，正文和批注随故事库一起保存。', 'Your saved text and notes travel with the library.'],
        },
        {
          id: 'inline', label: ['正文页助手', 'In-page assistant'],
          steps: [
            ['选中一段正文，点浮动工具栏或顶部的狐狸图标。未选中文字时，助手会使用光标位置。', 'Select a passage and click the fox in the floating or top toolbar. Without a selection, the assistant uses your cursor position.'],
            ['写下要求，检查「正文增量改动」和上下文。发送时会带上本章原文、选区和增量。', 'Give instructions and check the context and changes. The request includes the chapter, selection and edits.'],
            ['用「定位」核对原句，逐条采纳或忽略。可取消采纳，也能全部采纳。原文已变时请重新生成。', 'Locate each sentence, then accept or ignore suggestions. You can undo acceptance or accept all. Regenerate if the original changed.'],
          ],
          outcome: ['采纳只改工作空间草稿。核对后再回正文「整理入库」。', 'Acceptance changes your local draft. Review it before saving to the library.'],
        },
      ],
    },
    tip: {
      title: ['标题旁的 M 是什么？', 'What does M mean?'],
      text: ['这一章还有未入库修改。保存到工作空间只保留本机草稿。换电脑前先整理入库，双向引用只留在原工作空间。', 'This chapter has local changes. Saving the workspace keeps a local draft. Save to the library before moving computers. Two-way links stay in the original workspace.'],
    },
    related: [{ id: 'assistant', label: ['使用侧栏创作助手', 'Use the sidebar assistant'] }],
  },
  {
    id: 'graph', level: 1,
    summary: ['沿人物和情节的连线找到原文。', 'Follow connections from a character to a passage.'],
    nav: ['故事图谱', 'Story graph'],
    title: ['从图谱找回前情', 'Find the context in the graph'],
    intro: ['图谱左侧可按节点类型筛选。知道标题就用「标题搜索」，只记得内容时用「全库搜索」。', 'Filter by record type on the left. Use Title search for names or Full library search for other fields.'],
    keywords: ['双击 标题搜索 全库搜索 筛选 全图 概览 详情 关联 图谱 批注 斜杠 引用 新增拍 跳转到正文',
      'double click search overview node graph link related detail annotation slash reference beat filter jump writing'],
    action: 'openLibrary',
    instructions: {
      title: ['在自己的库里查找', 'Find it in your library'],
      steps: [
        ['在左侧打开「图谱」。用「标题搜索」输入拍的标题。等结果出现后，按回车定位第一项。', 'Open Graph. Use Title search to find a beat by name. When results appear, press Enter to locate the first match.'],
        ['双击节点打开详情。在「关联图谱」顶部切换「直接关联」或「两层关联」。', 'Double-click a node to open its details. In Related Graph, switch between Direct links and Two levels.'],
        ['回到图谱，右键点拍、场景或镜头，选「跳转到正文」。找不到段落时，在「节点列表 → 编排」核对归属。', 'Back in Graph, right-click a beat, scene or shot and choose Jump to Writing. If there is no linked passage, check Arrangements under Story records.'],
      ],
    },
    tip: {
      title: ['图谱还是空的？', 'Still an empty graph?'],
      text: ['在「节点列表 → 拍」中新增一拍，写下改变局面的行动。在摘要中输入 / 引用其他记录或批注，保存后回到图谱。', 'Add a beat under Story records and describe an action that changes the situation. Type / in the summary to reference a record or note, then save and return to the graph.'],
    },
  },
  {
    id: 'assistant', level: 2,
    summary: ['让助手提建议，自己决定保留哪几处。', 'Ask for edits and decide which ones to keep.'],
    nav: ['使用创作助手', 'Use Writing Assistant'],
    title: ['让创作助手接着写', 'Continue with Writing Assistant'],
    intro: ['打开侧栏「创作助手」，讨论情节或预览改动。发送前先配置文本模型。',
      'Open Writing Assistant in the sidebar to discuss the story or preview edits. Set up a text model before sending a request.'],
    keywords: ['侧栏 ai 续写 自动 仅回答 预览 核对 变更 确认 写入 连续性 # /',
      'sidebar AI continue writing automatic reply only preview review confirm save continuity slash hash'],
    action: 'assistant',
    instructions: {
      title: ['这次想做什么？', 'What do you want to do?'],
      choices: [
        {
          id: 'reply', label: ['先讨论写法', 'Discuss an idea'],
          steps: [
            ['在「输出方式」选「仅回答」。', 'Set Response mode to Reply Only.'],
            ['输入 / 选一条相关记录，再问「这一拍加什么阻碍，能让角色的选择更难？」', 'Type / to reference a record, then ask “What obstacle would make this character’s choice harder?”'],
            ['点「发送问题」，在助手回答中查看建议。', 'Select Send Question and read the suggestions in Assistant reply.'],
          ],
          outcome: ['「仅回答」会在当前页面显示文字回复。', 'Reply Only displays a written response on the page.'],
        },
        {
          id: 'revise', label: ['预览改稿', 'Preview a revision'],
          steps: [
            ['在「输出方式」选「自动」，输入 / 引用要改的拍。', 'Set Response mode to Automatic and type / to reference the beat you want to revise.'],
            ['写下要改的行动，并说明哪些事实要保留，再点「发送」。', 'Describe the action you want to change and which facts to keep, then select Send.'],
            ['如果生成了变更预览，核对原文、建议和连续性提示，勾选想保留的改动，再点「确认并写入」。', 'If you receive a change preview, compare the original and proposed edits, check continuity notices, select the changes you want, and choose Confirm and Save.'],
          ],
          outcome: ['确认时只会应用你选中的变更。', 'Confirmation applies the changes you selected.'],
        },
      ],
    },
    tip: {
      title: ['侧栏助手的 # 任务', 'Sidebar tasks with #'],
      text: ['输入 # 可选择「渲染」「追加新视频作为新章节」或「连续性校验」。抽模板在「新建故事库」中。', 'Type # to write chapters, append a video as a chapter or check continuity. Extract Template is in New Story Library.'],
    },
    related: [
      { id: 'writing', choice: 'inline', label: ['开始创作中的正文页助手', 'In-page assistant in Start writing'] },
      { id: 'arrange', label: ['探索渲染与导出', 'Explore rendering and export'] },
    ],
  },
]

export const reference: Lesson[] = [
  {
    id: 'models', level: 3,
    summary: ['为导入和创作助手连接模型服务。', 'Connect a model for imports and writing assistance.'],
    nav: ['配置模型', 'Set up models'],
    title: ['配置文本与视觉模型', 'Set up text and vision models'],
    intro: ['空白建库和本地编辑可以离线使用。生成、文本导入和渲染需要文本模型，视频导入还需要能读图的视觉模型。',
      'You can create a blank library and edit records offline. Generation, text imports, and rendering require a text model. Video imports also use a vision model that reads images.'],
    keywords: ['API Key 密钥 服务商 兼容 LLM VLM 视觉 联网 deepseek openai glm 阿里云',
      'API key credentials provider compatible LLM VLM vision offline online DeepSeek OpenAI GLM'],
    action: 'settings',
    instructions: {
      title: ['在「设置 → 系统 → 故事设置」中保存配置', 'Go to Settings → System → Story Settings'],
      steps: [
        ['为文本模型选择提供商和模型，填写 API 密钥。使用兼容接口时，按提供商的说明填写接口地址。', 'Choose a provider and model for text and enter the API key. For a compatible endpoint, use the base URL supplied by the provider.'],
        ['要导入视频，再为视觉模型选择支持图像输入的模型。', 'If you plan to import video, choose a vision model that accepts images.'],
        ['点「保存」，看到保存提示后再提交任务。', 'Select Save and wait for the confirmation before starting a task.'],
      ],
    },
    tip: {
      title: ['哪些内容会发给模型？', 'What is sent to the model?'],
      text: ['故事库文件保存在本机。调用模型时，当前任务使用的故事上下文会发给配置的服务商。视频导入也会发送选中的关键帧。',
        'The story library file stays on your device. For each model request, the story context used by the task goes to your configured provider. Video imports also send selected keyframes.'],
    },
  },
  {
    id: 'video', level: 2,
    summary: ['对照原片，调整场景和镜头的时间。', 'Check scenes and adjust shot timing.'],
    nav: ['导入视频与轨道', 'Import video and edit tracks'],
    title: ['把视频整理成分镜轨道', 'Turn a video into editable tracks'],
    intro: ['视频导入按时间整理拍、场景和镜头。首次尝试时可以先用短片，便于对照原片检查结果。',
      'A video import creates beats, scenes, and shots in time order. Start with a short clip so you can compare the results with the source.'],
    keywords: ['视频 mp4 mov mkv m4v webm 分镜 时间线 关键帧 字幕 对白 导入 拖动 撤销 追加新视频作为新章节',
      'video MP4 MOV MKV M4V WebM timeline keyframes subtitles dialogue drag undo add new video as new chapter'],
    action: 'newLibrary',
    instructions: {
      title: ['从导入到剪辑时长', 'Import a clip and adjust shot timing'],
      steps: [
        ['配置文本和视觉模型。打开「新建故事库 → 导入视频」，选择源文件和保存位置，点「创建故事库」。', 'Set up text and vision models. In New Story Library, select Import Video, choose a source and save location, and select Create Story Library.'],
        ['导入成功后打开故事库，选左侧「轨道」，检查场景顺序和镜头时间。', 'Once the import succeeds, open the story library and select Tracks. Check the scene order and shot timing.'],
        ['拖动镜头调整位置，拖动边缘调整起止时间。核对关联场景和拍，点「保存轨道」。', 'Drag a shot to move it or drag its edge to change the timing. Check the related scenes and beats, then save.'],
      ],
    },
    tip: {
      title: ['已有第一集？', 'Already have the first episode?'],
      text: ['在同一个库打开「创作助手」，输入 # 选择「追加新视频作为新章节」，选中要追加到的剧本稿件后再提交。',
        'In the same library, open Writing Assistant, type # to select Add New Video as New Chapter, and choose the script to append it to before starting the task.'],
    },
    related: [{ id: 'models', label: ['配置视觉模型', 'Set up a vision model'] }],
  },
  {
    id: 'arrange', level: 2,
    summary: ['按章节顺序生成 Markdown 文件。', 'Turn ordered chapters into Markdown files.'],
    nav: ['渲染与导出', 'Render and export'],
    title: ['把稿件渲染成正文', 'Render manuscripts into readable text'],
    intro: ['渲染把选中的稿件写成 Markdown，方便继续编辑或导出。',
      'Rendering turns a selected manuscript into Markdown that you can edit or export.'],
    keywords: ['编排 渲染 小说 短剧 章节 导出 Markdown 正文 稿件 模板 连续性',
      'arrange render novel screenplay short drama chapter export Markdown manuscript template continuity'],
    action: 'assistant',
    instructions: {
      title: ['选择稿件，生成正文', 'Choose a manuscript and generate its text'],
      steps: [
        ['在左侧「编排」检查已有稿件，核对章节、场景或镜头顺序。', 'Open Arrangements in the sidebar to review an existing manuscript and check the order of chapters, scenes, or shots.'],
        ['打开「创作助手」，输入 # 选「渲染」，选择稿件和输出目录，点「提交任务」。', 'Open Writing Assistant, type # and choose Write Chapters, select a manuscript and output folder, then click Start Task.'],
        ['任务完成后查看输出的 Markdown 文件。', 'Open the Markdown output when the task finishes.'],
      ],
    },
    tip: {
      title: ['想检查前后衔接，或复用这个结构？', 'Need to check continuity or reuse the structure?'],
      text: ['输入 # 可选「连续性校验」查看问题和建议；想复用结构，打开「新建故事库 → 抽模板」，把叙事结构保存成模板 .db。',
        'Type # and choose Check Continuity for findings and suggestions. To reuse the structure, open New Story Library → Extract Template and save the narrative structure as a template .db file.'],
    },
    related: [{ id: 'tasks', label: ['查看任务和输出', 'Find tasks and their output'] }],
  },
  {
    id: 'template', level: 2,
    summary: ['保存叙事结构，用它开始下一份稿件。', 'Save a narrative structure for your next manuscript.'],
    nav: ['复用模板', 'Reuse a template'],
    title: ['用已有结构新建故事', 'Start from an existing structure'],
    intro: ['模板保存可复用的叙事结构。先配置文本模型，再选取自己的故事库或模板。', 'A template holds reusable narrative structure. Set up a text model and choose your own library or template.'],
    keywords: ['模板 抽模板 创作要求 提示词', 'extract template writing instructions prompt'],
    action: 'newLibrary',
    instructions: {
      title: ['选择起点', 'Choose a starting point'],
      choices: [
        {
          id: 'extract', label: ['抽模板', 'Extract Template'],
          steps: [
            ['打开「新建故事库」，选「抽模板」。', 'Open New Story Library and select Extract Template.'],
            ['点「选择故事库…」，打开自己的 .db 文件。', 'Select Choose Story Library and open your .db file.'],
            ['用「保存位置…」选择新文件，点「创建故事库」。', 'Choose a new file under Save Location and select Create Story Library.'],
          ],
          outcome: ['看到「模板已创建」后，即可用它新建故事。', 'Once the template is ready, use it to create a new story.'],
        },
        {
          id: 'template', label: ['从模板创建', 'Create from Template'],
          steps: [
            ['在「新建故事库」选「从模板创建」。', 'In New Story Library, select Create from Template.'],
            ['点「选择模板…」打开模板库，填写创作要求。', 'Choose Template opens a template library. Enter your writing instructions.'],
            ['选好保存位置，点「创建故事库」。', 'Choose a save location and select Create Story Library.'],
          ],
          outcome: ['完成后，点「打开故事库」检查新库。', 'Select Open Story Library to review the result.'],
        },
      ],
    },
    related: [{ id: 'models', label: ['配置文本模型', 'Set up a text model'] }],
  },
  {
    id: 'glossary', level: 3,
    summary: ['查找拍、伏笔、编排等词的含义。', 'Look up beats, hints and other writing terms.'],
    nav: ['术语表', 'Glossary'],
    title: ['查阅写作术语', 'Look up writing terms'],
    intro: ['输入关键词，查阅正文和图谱中的常用词。', 'Search terms used in Writing and Graph.'],
    keywords: ['术语 概念 名词 解释', 'glossary terms definitions'],
    instructions: {
      title: ['写作与故事结构', 'Writing and story structure'],
      terms: [
        [['故事库', 'Story library'], ['一个 .db 文件，保存已入库的正文、批注、故事节点和关联。', 'A .db file containing saved writing, notes, records and connections.']],
        [['稿件与章节', 'Manuscript and chapter'], ['稿件是作品的一个版本，可以是小说或剧本。章节是正文的编辑单位，剧本中称为集。', 'A manuscript is a version of a work. Write one chapter at a time, or one episode in a script.']],
        [['场与镜头', 'Scene and shot'], ['场把同一时空的行动放在一起。镜头是场中的一段连续画面。', 'A scene groups action in one time and place. A shot is one continuous view.']],
        [['拍', 'Beat'], ['让局面发生变化的一次行动。', 'An action that changes the situation.']],
        [['节点与关联', 'Node and connection'], ['图谱上一条记录是一个节点。连接人物和拍的线可以表示谁参与了行动。', 'A node is a record. A line between a character and a beat can show who participated.']],
        [['实体与称谓', 'Entity and alias'], ['人物、地点或物件都可以是实体。称谓记录同一实体的不同叫法。', 'A person, place or object can be an entity. Aliases are other names for it.']],
        [['伏笔与回收', 'Foreshadowing and payoff'], ['伏笔是提前留下的线索。后文揭示线索的含义时，就完成了回收。', 'Foreshadowing plants a clue. A payoff reveals its significance later.']],
        [['事实与知晓', 'Fact and knowledge'], ['事实记录发生了什么，知晓记录谁在何时知道这件事。读者和角色掌握的信息可以不同。', 'A fact records what happened. Knowledge records who learned it and when.']],
        [['情节线与时间线', 'Plotline and timeline'], ['情节线串起相关的拍。时间线记录事件的先后。', 'A plotline connects related beats. A timeline orders events.']],
        [['批注与双向引用', 'Note and backlink'], ['批注是贴在原文或节点上的说明。关联可从选区跳到目标，也可从目标反查来源。', 'A note comments on text or a record. A link leads to the target, and its backlink returns to the source.']],
        [['工作空间与入库', 'Workspace and saving'], ['工作空间保留本机草稿。整理入库才会把正文和批注写进故事库。', 'The workspace holds local drafts. Saving to the library writes the text and notes to the database.']],
        [['增量改动', 'Changes since last save'], ['当前草稿与库中正文相比新增、删除或改写的段落。', 'Paragraphs added, removed or edited since the last save to the library.']],
        [['上下文与连续性', 'Context and continuity'], ['上下文是提供给助手的故事资料。连续性校验帮助找出前后矛盾。', 'Context is the story material given to the assistant. Continuity checks help spot contradictions.']],
        [['渲染与抽模板', 'Rendering and template extraction'], ['渲染把稿件写成 Markdown。抽模板把叙事结构保存为可复用的模板库。', 'Rendering produces Markdown from a manuscript. Template extraction saves reusable story structure.']],
      ],
    },
  },
  {
    id: 'tasks', level: 3,
    summary: ['查看后台进度，找到输出文件和错误日志。', 'Find running tasks, output files and error logs.'],
    nav: ['任务与故障排查', 'Tasks and troubleshooting'],
    title: ['查看进度、结果和错误', 'Check progress, results, and errors'],
    intro: ['建库、生成和渲染可以在后台运行。从「窗口 → 任务管理」找到任务，继续在故事库里工作。',
      'Library creation, generation, and rendering can run in the background. Find them under Window → Task Manager while you keep working in your library.'],
    keywords: ['日志 失败 卡住 暂停 恢复 继续 取消 并发 模型报错 进度 结果 任务管理',
      'logs failed stuck pause resume retry restart cancel queue concurrency API error progress results task manager'],
    action: 'tasks',
    instructions: {
      title: ['按任务状态决定下一步', 'Use the status to decide what to do'],
      steps: [
        ['排队或运行中：选中任务查看当前阶段。有「暂停任务」按钮时，可以暂停并稍后继续。', 'Queued or running: select the task to check its current stage. If Pause Task is available, you can pause and resume it later.'],
        ['已完成：在详情里查看结果或输出文件。', 'Succeeded: open the task details to find the result or output files.'],
        ['失败：先看错误和日志。模型报错时，核对提供商、模型名、密钥和网络；导入报错时，核对源文件和保存位置。修正后从原入口重新提交。', 'Failed: read the error and logs. For model errors, check the provider, model name, key, and network. For import errors, check the source and save location. Fix the issue, then start a new task from the original screen.'],
      ],
    },
    related: [{ id: 'models', label: ['检查模型设置', 'Check model settings'] }],
  },
]

export const lessons = [...quickStart, ...reference].sort((a, b) => a.level - b.level)

export const examples: Record<string, Copy> = {
  seed: ['[人物]想要[目标]，却遇到[阻碍]，必须在[选择一]和[选择二]之间做决定。', '[Character] wants [goal] but encounters [obstacle] and must choose between [option A] and [option B].'],
  template: ['体裁：[体裁]。保留[结构要点]，重新设计[人物与冲突]。', 'Genre: [genre]. Keep [structural elements] and redesign [characters and conflict].'],
  inline: ['精简选中的段落，保留原意和叙述视角。', 'Shorten the selection while keeping its meaning and point of view.'],
  reply: ['检查这段情节的因果关系，列出需要补充的动机。', 'Check cause and effect and list any missing motivations.'],
  revise: ['调整这一拍的行动顺序，保留已知事实，标出需要补充的伏笔。', 'Reorder the action in this beat, preserve established facts and flag any missing hints.'],
}
