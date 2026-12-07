export type Copy = readonly [zh: string, en: string]
export type Action = 'newLibrary' | 'openLibrary' | 'assistant' | 'settings' | 'tasks'

interface Choice {
  id: string
  label: Copy
  steps: Copy[]
  outcome: Copy
}

export interface Lesson {
  id: string
  nav: Copy
  title: Copy
  intro: Copy
  keywords: Copy
  action: Action
  instructions: { title: Copy; steps: Copy[] } | { title: Copy; choices: Choice[] }
  related?: { id: string; label: Copy }
  tip?: { title: Copy; text: Copy }
}

export const quickStart: Lesson[] = [
  {
    id: 'create',
    nav: ['建立故事库', 'Create a library'],
    title: ['建立第一个故事库', 'Create your first story library'],
    intro: ['故事库把人物、情节和伏笔存成可以互相引用的记录。选一种起点，跟着步骤建立自己的库。',
      'A story library keeps characters, events, and plot threads in records you can link. Choose a starting point and follow the steps to create your own.'],
    keywords: ['新建 故事库 .db 小说 剧本 短剧 开场 导入 建库 txt markdown epub mp4 模板',
      'new database db novel screenplay script opening import TXT Markdown EPUB MP4 template'],
    action: 'newLibrary',
    instructions: {
      title: ['你手头有什么？', 'What are you starting with?'],
      choices: [
        {
          id: 'blank', label: ['从零开始', 'Nothing yet'],
          steps: [
            ['在「新建故事库」中选「空白故事库」，填写故事标题和体裁。练习时可以用《午夜来信》。', 'In New Story Library, choose Blank Library and enter a title and genre. For practice, try The Midnight Letter.'],
            ['点「保存位置…」选一个新文件，再点「创建故事库」。', 'Choose a new file under Save Location, then select Create Story Library.'],
            ['看到「故事库已创建」后，点「打开故事库」。', 'When creation is complete, select Open Story Library.'],
          ],
          outcome: ['你会得到一个本地 .db 文件。空白库可以离线创建。', 'You’ll have a local .db file. You can create a blank library offline.'],
        },
        {
          id: 'premise', label: ['一句话设想', 'A premise'],
          steps: [
            ['先保存文本模型配置。在「新建故事库」中选「从一句话创建」。', 'Save your text model settings first. In New Story Library, choose Start from a Premise.'],
            ['写一句带冲突的设想，例如「邮差收到一封来自明天的信，寄件人是他自己」。选择体裁和开场方案数量，再点「生成开场方案」。', 'Enter a premise with a conflict. Try “A postman gets a letter from tomorrow, addressed to him in his own handwriting.” Choose a genre and number of openings, then select Generate Openings.'],
            ['选一个方案，核对标题、人物和开场情节。选择保存位置，再点「确认开场并创建故事库」。', 'Pick an opening and review the title, characters, and opening beats. Choose where to save the library, then confirm the opening and create it.'],
          ],
          outcome: ['开场方案可先编辑，确认后才会写入故事库。', 'You can edit the opening before confirming and saving it to the library.'],
        },
        {
          id: 'text', label: ['已有文稿', 'A draft'],
          steps: [
            ['先保存文本模型配置，然后在「新建故事库」中选「导入文本」。', 'Save your text model settings, then choose Import Text in New Story Library.'],
            ['选择 .txt、.md 或 .epub 文件，选好体裁和保存位置，再点「创建故事库」。', 'Choose a .txt, .md, or .epub file, select a genre and save location, then select Create Story Library.'],
            ['打开生成的库，从「审阅」核对导入结果。', 'Open the resulting library and use Review to check the import.'],
          ],
          outcome: ['导入会把文稿整理为人物、情节、关系等可引用的记录。', 'The import turns the draft into records you can reference, such as characters, events, and relationships.'],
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
        {
          id: 'template', label: ['已有模板', 'A template'],
          steps: [
            ['先保存文本模型配置，再选「从模板创建」。', 'Save your text model settings, then choose Create from Template.'],
            ['点「选择模板…」选择模板 .db，写下新的创作要求。也可以提供写作技能文件。', 'Select a template .db under Choose Template and enter new writing instructions. You can also supply a writing skill file.'],
            ['为新库选择保存位置，点「创建故事库」，完成后打开核对。', 'Choose where to save the new library, select Create Story Library, and open it to review the result.'],
          ],
          outcome: ['新库沿用模板的叙事结构，供你发展自己的故事。', 'The new library uses the template’s narrative structure as a starting point for your own story.'],
        },
      ],
    },
    related: { id: 'models', label: ['先配置模型', 'Set up a model first'] },
  },
  {
    id: 'graph',
    nav: ['浏览故事图谱', 'Explore the graph'],
    title: ['从图谱找回前情', 'Find the context in the graph'],
    intro: ['图谱把人物、拍和伏笔连起来。每个节点是一条故事记录。「拍」记录一个行动怎样改变局面。',
      'The graph links characters, beats, and plot threads. Each node is a story record. A beat captures how an action changes the situation.'],
    keywords: ['双击 搜索 全图 概览 详情 关联 图谱 批注 斜杠 引用 新增拍',
      'double click search overview node graph link related detail annotation slash reference beat'],
    action: 'openLibrary',
    instructions: {
      title: ['试着找到一条记录', 'Find a story record'],
      steps: [
        ['打开已有的故事库 .db 文件，在左侧选「全图」。', 'Open a story library .db file and choose Graph in the sidebar.'],
        ['搜索一个人物或事件，再按节点类型缩小范围。双击节点打开详情。', 'Search for a character or event and narrow the results by record type. Double-click a node to open its details.'],
        ['到「拍」里打开一条记录。在摘要中输入 /，选择要引用的人物、事件或批注。', 'Go to Beats and open a record. Type / in its summary to reference a character, event, or annotation.'],
      ],
    },
    tip: {
      title: ['打开的是空白库？', 'Working in a blank library?'],
      text: ['从左侧「拍」点「新增拍」。可以先写下「邮差认出信封上的笔迹」，保存后回到全图查看这条记录。',
        'Go to Beats and add a beat. Try writing “The postman recognizes the handwriting on the envelope.” Save it, then return to the graph to find the new record.'],
    },
  },
  {
    id: 'assistant',
    nav: ['使用创作助手', 'Use Writing Assistant'],
    title: ['让创作助手接着写', 'Continue with Writing Assistant'],
    intro: ['打开有内容的故事库，在左侧选「创作助手」。提交前先确认文本模型已保存，再选你想要的结果。',
      'Open a library with some story records and select Writing Assistant in the sidebar. Make sure you have saved a text model, then choose the result you want.'],
    keywords: ['ai 续写 自动 仅回答 预览 核对 变更 确认 写入 连续性 # /',
      'AI continue writing automatic reply only preview review confirm save continuity slash hash'],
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
            ['写下具体改法，例如「让邮差到最后才认出笔迹，保留收到信的事实」，再点「发送」。', 'Describe the change, for example “Have the postman recognize the handwriting only at the end. Keep the fact that he received the letter.” Select Send.'],
            ['如果生成了变更预览，核对原文、建议和连续性提示，勾选想保留的改动，再点「确认并写入」。', 'If you receive a change preview, compare the original and proposed edits, check continuity notices, select the changes you want, and choose Confirm and Save.'],
          ],
          outcome: ['确认时只会应用你选中的变更。', 'Confirmation applies the changes you selected.'],
        },
      ],
    },
    related: { id: 'arrange', label: ['探索编排与导出', 'Explore arrangements and export'] },
  },
]

export const reference: Lesson[] = [
  {
    id: 'models',
    nav: ['配置模型', 'Set up models'],
    title: ['配置文本与视觉模型', 'Set up text and vision models'],
    intro: ['空白建库和本地编辑可以离线使用。生成、文本导入和编排需要文本模型，视频导入还需要能读图的视觉模型。',
      'You can create a blank library and edit records offline. Generation, text imports, and arranging require a text model. Video imports also use a vision model that reads images.'],
    keywords: ['API Key 密钥 服务商 兼容 LLM VLM 视觉 联网 deepseek openai glm 阿里云',
      'API key credentials provider compatible LLM VLM vision offline online DeepSeek OpenAI GLM'],
    action: 'settings',
    instructions: {
      title: ['在「故事」设置中保存配置', 'Save the configuration in Story settings'],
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
    id: 'video',
    nav: ['导入视频与轨道', 'Import video and edit tracks'],
    title: ['把视频整理成分镜轨道', 'Turn a video into editable tracks'],
    intro: ['视频导入按时间整理拍、场景和镜头。首次尝试时可以先用短片，便于对照原片检查结果。',
      'A video import creates beats, scenes, and shots in time order. Start with a short clip so you can compare the results with the source.'],
    keywords: ['视频 mp4 mov mkv m4v webm 分镜 时间线 关键帧 字幕 对白 导入 拖动 撤销 追加一集',
      'video MP4 MOV MKV M4V WebM timeline keyframes subtitles dialogue drag undo import another episode'],
    action: 'newLibrary',
    instructions: {
      title: ['从导入到剪辑时长', 'Import a clip and adjust shot timing'],
      steps: [
        ['配置文本和视觉模型。打开「新建故事库 → 导入视频」，选择源文件和保存位置，提交任务。', 'Set up text and vision models. In New Story Library, select Import Video, choose a source and save location, and start the task.'],
        ['导入成功后打开故事库，选左侧「轨道」，检查场景顺序和镜头时间。', 'Once the import succeeds, open the story library and select Tracks. Check the scene order and shot timing.'],
        ['拖动镜头调整位置，拖动边缘调整起止时间。核对关联场景和拍，再保存。', 'Drag a shot to move it or drag its edge to change the timing. Check the related scenes and beats, then save.'],
      ],
    },
    tip: {
      title: ['已有第一集？', 'Already have the first episode?'],
      text: ['在同一个库打开「创作助手」，输入 # 选择「追加一集」，选中要追加到的草稿后再提交。',
        'In the same library, open Writing Assistant, type # to select Import Another Episode, and choose the draft to append it to before starting the task.'],
    },
    related: { id: 'models', label: ['配置视觉模型', 'Set up a vision model'] },
  },
  {
    id: 'arrange',
    nav: ['编排与导出', 'Arrange and export'],
    title: ['把故事排成可交付的稿件', 'Arrange your story into a manuscript'],
    intro: ['编排把已有故事记录组织成一份草稿，渲染再把选中的草稿写成 Markdown。',
      'Arranging organizes story records into a draft. Rendering turns the selected draft into Markdown.'],
    keywords: ['编排 渲染 小说 短剧 章节 导出 Markdown 正文 草稿 模板 连续性',
      'arrange render novel screenplay short drama chapter export Markdown manuscript draft template continuity'],
    action: 'assistant',
    instructions: {
      title: ['先编排，再生成正文', 'Arrange the story, then write the manuscript'],
      steps: [
        ['在「创作助手」输入 #，选「编排」。选择体裁并填写意图，例如「前三场逐步揭开信件来源」，再提交任务。', 'In Writing Assistant, type # and choose Arrange. Choose a format and describe your goal, such as “Reveal where the letter came from over the first three scenes.” Start the task.'],
        ['在左侧「编排」检查生成的草稿，核对章节、场景或镜头顺序。', 'Open Arrangements in the sidebar to review the draft and check the order of chapters, scenes, or shots.'],
        ['回到「创作助手」，输入 # 选「渲染」，选择草稿和输出目录。任务完成后查看输出的 Markdown 文件。', 'Return to Writing Assistant, type # and choose Write Chapters, then select the draft and output folder. Open the Markdown output when the task finishes.'],
      ],
    },
    tip: {
      title: ['想检查前后衔接，或复用这个结构？', 'Need to check continuity or reuse the structure?'],
      text: ['输入 # 可选「连续性校验」查看问题和建议，也可选「抽模板」把叙事结构保存成模板 .db。',
        'Type # and choose Check Continuity for findings and suggestions, or Extract Template to save the narrative structure as a template .db file.'],
    },
    related: { id: 'tasks', label: ['查看任务和输出', 'Find tasks and their output'] },
  },
  {
    id: 'tasks',
    nav: ['任务与故障排查', 'Tasks and troubleshooting'],
    title: ['查看进度、结果和错误', 'Check progress, results, and errors'],
    intro: ['建库、生成和编排可以在后台运行。从「窗口 → 任务管理」找到任务，继续在故事库里工作。',
      'Library creation, generation, and arranging can run in the background. Find them under Window → Task Manager while you keep working in your library.'],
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
    related: { id: 'models', label: ['检查模型设置', 'Check model settings'] },
  },
]

export const lessons = [...quickStart, ...reference]
