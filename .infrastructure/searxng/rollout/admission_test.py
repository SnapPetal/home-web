import unittest
from unittest.mock import Mock
import admission as a

def d(i):return 'sha256:'+format(i,'064x')
def imgs(n):return {d(i):{'tag'+str(i)} for i in range(n)}
def base():return {'searxng':{'image':a.rollout.REPOSITORY+':tag0'},'cloudflared':{'image':a.rollout.REPOSITORY+'@'+d(1)}}
class AdmissionTests(unittest.TestCase):
    def test_no_image_count_limit(self):
        for count in [18,19,20,21,1000]:
            a.admit(imgs(count),2,base(),['new'])
            a.admit(imgs(count),0,base(),[])
    def test_preserves_all_images(self):
        before=imgs(10);snapshot={d:set(t) for d,t in before.items()};a.admit(before,2,base(),['new']);self.assertEqual(before,snapshot)
    def test_missing_or_untagged_current(self):
        for images in [{d(0):{'tag0'}},{d(0):{'tag0'},d(1):set()}]:
            with self.assertRaises(ValueError):a.admit(images,2,base(),[])
    def test_reused_tag_blocks(self):
        with self.assertRaises(ValueError):a.admit(imgs(2),2,base(),['tag1'])
    def test_reservation_bounds(self):
        for reserve in [-1,3,True,2.0]:
            with self.assertRaises(ValueError):a.admit(imgs(2),reserve,base(),[])
    def test_pagination(self):
        call=Mock(side_effect=[{'imageDetails':[{'imageStatus':'ACTIVE','imageDigest':d(0),'imageTags':['tag0']}],'nextToken':'n'}, {'imageDetails':[{'imageStatus':'ACTIVE','imageDigest':d(1),'imageTags':['tag1']}]}])
        self.assertEqual(a.inventory(call),imgs(2));self.assertEqual(call.call_args.args[2]['nextToken'],'n')
    def test_duplicate_digest_counts_once(self):
        call=Mock(return_value={'imageDetails':[{'imageStatus':'ACTIVE','imageDigest':d(0)},{'imageStatus':'ACTIVE','imageDigest':d(0)}]});self.assertEqual(len(a.inventory(call)),1)
    def test_pagination_and_schema_fail_closed(self):
        for response in [{}, {'imageDetails':None},{'imageDetails':[{'imageDigest':'malformed'}]},{'imageDetails':[],'nextToken':'repeat'}]:
            with self.assertRaises(ValueError):a.inventory(Mock(return_value=response))
    def test_archive_and_unknown_status_fail_closed(self):
        for status in ['ARCHIVED','ACTIVATING','UNKNOWN',None]:
            with self.assertRaises(ValueError):a.inventory(Mock(return_value={'imageDetails':[{'imageDigest':d(0),'imageStatus':status}]}))
    def test_all_statuses_requested(self):
        call=Mock(return_value={'imageDetails':[]});a.inventory(call)
        self.assertEqual(call.call_args.args[2]['filter'],{'imageStatus':'ANY'})
    def test_falsey_malformed_cursor_rejected(self):
        for token in [[],{},False,0]:
            with self.assertRaises(ValueError):a.inventory(Mock(return_value={'imageDetails':[],'nextToken':token}))
    def test_capacity_failure_stops_before_inventory(self):
        import os
        from unittest.mock import patch
        env={'GITHUB_REF':'refs/heads/main','GITHUB_EVENT_NAME':'workflow_dispatch','GITHUB_REPOSITORY':'SnapPetal/home-web','GITHUB_SHA':'a','EXPECTED_SOURCE_SHA':'a','ROLLOUT_CONFIRMATION':a.rollout.CONFIRM}
        with patch.dict(os.environ,env,clear=True),patch('capacity.load',return_value={}),patch('capacity.check',side_effect=ValueError('blocked')),patch.object(a,'inventory') as inv:
            with self.assertRaises(ValueError):a.main()
            inv.assert_not_called()
    def test_inventory_delay_or_drift_blocks_admission(self):
        import os
        from unittest.mock import patch
        env={'GITHUB_REF':'refs/heads/main','GITHUB_EVENT_NAME':'workflow_dispatch','GITHUB_REPOSITORY':'SnapPetal/home-web','GITHUB_SHA':'a','EXPECTED_SOURCE_SHA':'a','ROLLOUT_CONFIRMATION':a.rollout.CONFIRM}
        for drift in [True,False]:
            with patch.dict(os.environ,env,clear=True),patch('capacity.load',return_value={'version':74}),patch('capacity.check',return_value=({},base(),{},40)),patch.object(a,'inventory',return_value=imgs(2)),patch.object(a.rollout,'service_now',return_value={}),patch('capacity.same',return_value={} if drift else base()),patch.object(a.rollout,'validate_evidence',side_effect=ValueError('expired') if not drift else None),patch.object(a,'admit') as admit:
                with self.assertRaises(ValueError):a.main()
                admit.assert_not_called()
    def test_partial_push_over_twenty_keeps_safety_checks(self):
        a.admit(imgs(20),1,base(),['new'])
        a.admit(imgs(21),1,base(),['new'])
        with self.assertRaises(ValueError):a.admit(imgs(21),1,base(),['tag20'])
        without_current=imgs(21);del without_current[d(1)]
        with self.assertRaises(ValueError):a.admit(without_current,1,base(),['new'])
    def test_no_delete_source_and_before_each_push(self):
        from pathlib import Path
        source=Path(__file__).with_name('build_images.sh').read_text()
        self.assertLess(source.index('admission.py'),source.index('docker push'))
        self.assertIn('admission.py" "$remaining" "${tag##*:}"',source)
        self.assertNotIn('batch-delete-image',source)
if __name__=='__main__':unittest.main()
