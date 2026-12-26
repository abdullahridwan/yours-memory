import { createElement as h, Fragment } from 'react'
import { registerRoot } from 'remotion'
import { OpenBook } from './film'
import { Hubs } from './hub'
registerRoot(() => h(Fragment, null, h(OpenBook), h(Hubs)))
