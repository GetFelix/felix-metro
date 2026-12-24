- Time travel and a resident's day work on a log that starts past offset 0 or has offsets holding no record, as a
  Felix 0.8 log does.
- The city picker fills on a Felix 0.8 log, and the page no longer subscribes again for offsets that hold no record.
- A restart and a fork work over a log with offsets that hold no record in its middle, as a leader change leaves. A
  tick that is really missing is still refused.
- A leader change while the sim is running no longer stops the city with "another sim is writing it". The sim
  appends after the offsets that hold no record, and still stops when another writer's record is there.
