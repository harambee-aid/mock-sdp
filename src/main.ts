import { createMockSdp } from './server.js';

const port = Number(process.env['PORT'] ?? 8000);
const apiKey = process.env['MOCK_SDP_API_KEY'];

const { server } = createMockSdp(apiKey ? { apiKey } : {});
server.listen(port, () => {
  console.log(`mock-sdp listening on http://localhost:${port}`);
});
