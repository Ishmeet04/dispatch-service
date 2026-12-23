import express from 'express'
import swaggerUi from 'swagger-ui-express'

const app = express()
const spec = {
  openapi: '3.0.3',
  info: { title: 'Tomato Live', version: '0.1.0' },
  paths: {
    '/health': { get: { responses: { 200: { description: 'Alive' } } } }
  }
}
app.get('/health', (req, res) => res.json({ status: 'ok' }))
app.get('/openapi.json', (req, res) => res.json(spec))
app.use('/docs', swaggerUi.serve, swaggerUi.setup(spec))
const port = Number(process.env.PORT ?? 8000)
app.listen(port, '0.0.0.0', () => console.log('Listening on', port))
