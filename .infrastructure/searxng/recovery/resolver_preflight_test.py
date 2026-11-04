import unittest
from unittest.mock import Mock
from resolver_preflight import check

class ResolverTest(unittest.TestCase):
    def test_supported_tool(self):
        post=Mock(side_effect=[({'result':{}},'session'),({},None),
            ({'result':{'tools':[{'name':'aws___call_aws'}]}},None)])
        check(post)
        self.assertEqual([c.args[0]['method'] for c in post.call_args_list],
                         ['initialize','notifications/initialized','tools/list'])
        self.assertNotIn('tools/call',[c.args[0]['method'] for c in post.call_args_list])

    def test_paginated_tools(self):
        post=Mock(side_effect=[({'result':{}},'s'),({},None),
            ({'result':{'tools':[],'nextCursor':'next'}},None),
            ({'result':{'tools':[{'name':'aws___call_aws'}]}},None)])
        check(post)
        self.assertEqual(post.call_args_list[-1].args[0]['params'],{'cursor':'next'})

    def test_missing_tool(self):
        post=Mock(side_effect=[({'result':{}},'s'),({},None),({'result':{'tools':[]}},None)])
        with self.assertRaises(RuntimeError):check(post)

    def test_protocol_error(self):
        with self.assertRaises(RuntimeError):check(Mock(return_value=({'error':{}},None)))

if __name__=='__main__':unittest.main()
